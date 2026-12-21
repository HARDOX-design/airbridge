const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-bulk-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const { app, server, stateStore, UPLOADS_DIR } = require('../index');
const { MAX_BULK_DELETE_FILES } = require('../routes/files');
const {
  clearShareLinks,
  createShareLink,
  getShareLinkById,
} = require('../security/shareLinks');

describe('Bulk Delete Integration Tests', () => {
  it('validates request format, protects against traversal, and deletes files/folders in batch', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Rejects invalid payload
      const emptyRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(emptyRes.status, 400);

      // 2. Setup dummy files and folders in UPLOADS_DIR
      const file1 = path.join(UPLOADS_DIR, 'bulk_test_a.txt');
      const file2 = path.join(UPLOADS_DIR, 'bulk_test_b.txt');
      const testDir = path.join(UPLOADS_DIR, 'bulk_test_folder');
      const nestedFile = path.join(testDir, 'nested.txt');

      fs.writeFileSync(file1, 'hello 1');
      fs.writeFileSync(file2, 'hello 2');
      if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });
      fs.writeFileSync(nestedFile, 'nested content');

      // Add to targetedFiles state
      stateStore.setTargetedFile('bulk_test_a.txt', {
        recipientIds: ['device_1'],
      });

      // 3. Test path traversal safety alongside valid files
      const traversalRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: ['../../outside_secret.txt', 'bulk_test_a.txt'],
        }),
      });
      assert.equal(traversalRes.status, 200);
      const traversalData = await traversalRes.json();
      assert.equal(traversalData.deletedCount, 1);
      assert.ok(traversalData.deleted.includes('bulk_test_a.txt'));
      assert.ok(
        traversalData.errors.some((e) =>
          e.filename.includes('outside_secret.txt'),
        ),
      );
      assert.equal(fs.existsSync(file1), false);
      assert.equal(stateStore.getTargetedFile('bulk_test_a.txt'), null);

      // 4. Test deleting remaining file and folder via DELETE /api/files/bulk-delete
      const batchRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: ['bulk_test_b.txt', 'bulk_test_folder'],
        }),
      });
      assert.equal(batchRes.status, 200);
      const batchData = await batchRes.json();
      assert.equal(batchData.deletedCount, 2);
      assert.equal(fs.existsSync(file2), false);
      assert.equal(fs.existsSync(testDir), false);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects symbolic links in single and bulk deletes without touching external targets', async (t) => {
    const outsideDir = path.join(TEST_ROOT_DIR, 'outside_symlink_target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'do-not-delete');

    const linkedFile = path.join(UPLOADS_DIR, 'linked_secret.txt');
    const linkedDir = path.join(UPLOADS_DIR, 'linked_dir');
    try {
      fs.symlinkSync(outsideSecret, linkedFile);
      fs.symlinkSync(outsideDir, linkedDir, 'dir');
    } catch (err) {
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        t.skip('Symlinks are not permitted in this environment');
        return;
      }
      throw err;
    }

    const validFile = path.join(UPLOADS_DIR, 'valid_alongside_symlink.txt');
    fs.writeFileSync(validFile, 'ok to delete');

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // Single delete rejects symlink file and file inside symlinked directory
      const singleFileRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'linked_secret.txt' }),
      });
      assert.equal(singleFileRes.status, 500);
      const singleFileData = await singleFileRes.json();
      assert.match(singleFileData.error, /symbolic links/i);
      assert.equal(fs.existsSync(outsideSecret), true);
      assert.equal(fs.lstatSync(linkedFile).isSymbolicLink(), true);

      const singleDirChildRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'linked_dir/secret.txt' }),
      });
      assert.equal(singleDirChildRes.status, 500);
      assert.equal(fs.existsSync(outsideSecret), true);

      // Simulated peer gets 403 for symlink target
      const peerRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ filename: 'linked_secret.txt' }),
      });
      assert.equal(peerRes.status, 403);

      // Bulk delete rejects symlinks while still deleting valid files
      const bulkRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: [
            'linked_secret.txt',
            'linked_dir',
            'valid_alongside_symlink.txt',
          ],
        }),
      });
      assert.equal(bulkRes.status, 200);
      const bulkData = await bulkRes.json();
      assert.equal(bulkData.deletedCount, 1);
      assert.deepEqual(bulkData.deleted, ['valid_alongside_symlink.txt']);
      assert.equal(bulkData.errors.length, 2);
      assert.ok(
        bulkData.errors.some((e) => e.filename === 'linked_secret.txt'),
      );
      assert.ok(bulkData.errors.some((e) => e.filename === 'linked_dir'));
      assert.equal(fs.existsSync(validFile), false);
      assert.equal(fs.existsSync(outsideSecret), true);
      assert.equal(fs.lstatSync(linkedFile).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(linkedDir).isSymbolicLink(), true);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
      try {
        fs.unlinkSync(linkedFile);
      } catch {}
      try {
        fs.unlinkSync(linkedDir);
      } catch {}
    }
  });

  it('emits a single batched files_deleted broadcast for bulk delete and file_deleted for single delete', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = state.officeSecurity.enabled;
    state.officeSecurity.enabled = false;

    const received = [];
    let ws = null;

    try {
      ws = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_bulk_ws&name=BulkTestClient`,
        );
        sock.on('open', () => resolve(sock));
        sock.on('error', reject);
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'file_deleted' || msg.type === 'files_deleted') {
            received.push(msg);
          }
        } catch {}
      });

      const batchNames = ['ws_batch_1.txt', 'ws_batch_2.txt', 'ws_batch_3.txt'];
      for (const name of batchNames) {
        fs.writeFileSync(path.join(UPLOADS_DIR, name), `content ${name}`);
      }

      const bulkRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: batchNames }),
      });
      assert.equal(bulkRes.status, 200);
      const bulkData = await bulkRes.json();
      assert.equal(bulkData.deletedCount, 3);

      // Wait briefly for WebSocket delivery
      await new Promise((resolve) => setTimeout(resolve, 100));

      const batchedMsgs = received.filter((m) => m.type === 'files_deleted');
      const singleMsgs = received.filter((m) => m.type === 'file_deleted');
      assert.equal(batchedMsgs.length, 1);
      assert.equal(singleMsgs.length, 0);
      assert.deepEqual(batchedMsgs[0].filenames, batchNames);

      // Verify single delete still emits file_deleted
      const singleName = 'ws_single_delete.txt';
      fs.writeFileSync(path.join(UPLOADS_DIR, singleName), 'single');
      const singleRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: singleName }),
      });
      assert.equal(singleRes.status, 200);

      await new Promise((resolve) => setTimeout(resolve, 100));

      const singleMsgsAfter = received.filter((m) => m.type === 'file_deleted');
      assert.equal(singleMsgsAfter.length, 1);
      assert.equal(singleMsgsAfter[0].filename, singleName);
    } finally {
      state.officeSecurity.enabled = prevSec;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps event loop timers running during large folder deletes and handles concurrent deletes cleanly', async () => {
    const largeDirName = 'large_async_delete_folder';
    const largeDir = path.join(UPLOADS_DIR, largeDirName);
    for (let d = 0; d < 20; d++) {
      const subDir = path.join(largeDir, `sub_${d}`);
      fs.mkdirSync(subDir, { recursive: true });
      for (let f = 0; f < 60; f++) {
        fs.writeFileSync(path.join(subDir, `file_${f}.txt`), 'x');
      }
    }

    const concurrentFile = 'concurrent_delete_target.txt';
    fs.writeFileSync(path.join(UPLOADS_DIR, concurrentFile), 'race me');

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      let timerTicks = 0;
      const timer = setInterval(() => {
        timerTicks++;
      }, 1);

      let res;
      try {
        res = await fetch(`${baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: largeDirName }),
        });
      } finally {
        clearInterval(timer);
      }

      assert.equal(res.status, 200);
      assert.equal(fs.existsSync(largeDir), false);
      assert.ok(
        timerTicks > 0,
        `Expected event loop timers to fire during async folder delete, got ${timerTicks} ticks`,
      );

      // Concurrent delete of the same file returns 200 and 404 cleanly (never 500)
      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: concurrentFile }),
        }),
        fetch(`${baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: concurrentFile }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.ok(
        (statuses[0] === 200 && statuses[1] === 404) ||
          (statuses[0] === 200 && statuses[1] === 200),
        `Expected clean concurrent delete statuses, got ${JSON.stringify(statuses)}`,
      );
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, concurrentFile)),
        false,
      );
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects oversized bulk-delete batches on POST and DELETE without processing them', async () => {
    const protectedFile = 'oversized_batch_untouched.txt';
    const protectedFilePath = path.join(UPLOADS_DIR, protectedFile);
    fs.writeFileSync(protectedFilePath, 'must remain untouched');

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      const overLimit = [
        protectedFile,
        ...Array.from(
          { length: MAX_BULK_DELETE_FILES },
          (_, i) => `nonexistent_${i}`,
        ),
      ];
      assert.equal(overLimit.length, MAX_BULK_DELETE_FILES + 1);

      for (const method of ['POST', 'DELETE']) {
        const res = await fetch(`${baseUrl}/api/files/bulk-delete`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Simulated-Peer': '1',
          },
          body: JSON.stringify({ filenames: overLimit }),
        });
        assert.equal(res.status, 400);
        const data = await res.json();
        assert.match(data.error, new RegExp(String(MAX_BULK_DELETE_FILES)));
      }

      // Padded arrays with empty strings / non-strings still count toward the cap
      const paddedOverLimit = [
        protectedFile,
        ...Array.from({ length: MAX_BULK_DELETE_FILES }, (_, i) =>
          i % 2 === 0 ? '   ' : null,
        ),
      ];
      const paddedRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
        },
        body: JSON.stringify({ filenames: paddedOverLimit }),
      });
      assert.equal(paddedRes.status, 400);

      // Verify the real file in the rejected batches was never deleted
      assert.equal(fs.existsSync(protectedFilePath), true);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
      try {
        fs.unlinkSync(protectedFilePath);
      } catch {}
    }
  });

  it('deduplicates repeated trimmed filenames and accepts batches at the exact limit', async () => {
    const dupFile = 'bulk_dedup_target.txt';
    const dupFilePath = path.join(UPLOADS_DIR, dupFile);
    fs.writeFileSync(dupFilePath, 'delete once');

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // Exact-limit batch of repeated/trimmed entries should succeed and only process once
      const exactLimitBatch = Array.from(
        { length: MAX_BULK_DELETE_FILES },
        (_, i) => (i % 2 === 0 ? dupFile : `  ${dupFile}  `),
      );
      const res = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: exactLimitBatch }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.deletedCount, 1);
      assert.deepEqual(data.deleted, [dupFile]);
      assert.deepEqual(data.errors, []);
      assert.equal(fs.existsSync(dupFilePath), false);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
      try {
        fs.unlinkSync(dupFilePath);
      } catch {}
    }
  });

  it('handles overlapping parent-child delete targets without spurious errors and batches targetedFiles cleanup', async () => {
    const parentA = path.join(UPLOADS_DIR, 'overlap_parent_a');
    const parentB = path.join(UPLOADS_DIR, 'overlap_parent_b');
    fs.mkdirSync(path.join(parentA, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(parentB, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(parentA, 'sub', 'child_a.txt'), 'a');
    fs.writeFileSync(path.join(parentB, 'sub', 'child_b.txt'), 'b');

    // Also create a nested batch to verify no duplicate lstat walks and single targetedFiles prune
    const batchDir = path.join(UPLOADS_DIR, 'batch_perf', 'lvl2', 'lvl3');
    fs.mkdirSync(batchDir, { recursive: true });
    const batchFiles = [];
    for (let i = 0; i < 6; i++) {
      const rel = `batch_perf/lvl2/lvl3/item_${i}.txt`;
      fs.writeFileSync(path.join(UPLOADS_DIR, rel), `item-${i}`);
      stateStore.setTargetedFile(rel, { recipientIds: [`dev_bulk_${i}`] });
      batchFiles.push(rel);
    }

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // 1. Overlapping parent-before-child and child-before-parent in the same request
      const overlapRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: [
            'overlap_parent_a',
            'overlap_parent_a/sub/child_a.txt',
            'overlap_parent_b/sub/child_b.txt',
            'overlap_parent_b',
          ],
        }),
      });
      assert.equal(overlapRes.status, 200);
      const overlapData = await overlapRes.json();
      assert.equal(overlapData.deletedCount, 4);
      assert.deepEqual(overlapData.errors, []);
      assert.equal(fs.existsSync(parentA), false);
      assert.equal(fs.existsSync(parentB), false);

      // 2. Single-pass lstat and single removeTargetedFiles call on nested batch
      let lstatCount = 0;
      let pruneCalls = 0;
      const origLstat = fs.promises.lstat.bind(fs.promises);
      const origPrune =
        stateStore._pruneUnreferencedRecipients.bind(stateStore);
      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        return origLstat(...args);
      };
      stateStore._pruneUnreferencedRecipients = (...args) => {
        pruneCalls += 1;
        return origPrune(...args);
      };

      try {
        const res = await fetch(`${baseUrl}/api/files/bulk-delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filenames: batchFiles }),
        });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.deletedCount, 6);
        assert.deepEqual(data.errors, []);
        // 3 shared dirs + 6 leaf files = 9 lstat calls (previously 6 * 9 = 54)
        assert.ok(
          lstatCount <= 12,
          `Expected <= 12 lstat calls for 6 nested files, got ${lstatCount}`,
        );
        assert.equal(
          pruneCalls,
          1,
          `Expected 1 recipient prune pass per bulk delete, got ${pruneCalls}`,
        );
        for (const rel of batchFiles) {
          assert.equal(stateStore.getTargetedFile(rel), null);
        }
      } finally {
        fs.promises.lstat = origLstat;
        stateStore._pruneUnreferencedRecipients = origPrune;
      }
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
      fs.rmSync(path.join(UPLOADS_DIR, 'batch_perf'), {
        recursive: true,
        force: true,
      });
    }
  });

  it('batches share-link invalidation into a single share_links_updated broadcast on bulk delete and respects caseInsensitive', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = state.officeSecurity.enabled;
    const prevCaseInsensitive = stateStore.caseInsensitive;
    state.officeSecurity.enabled = false;
    clearShareLinks();

    const received = [];
    let ws = null;

    try {
      ws = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_bulk_share&name=BulkShareClient`,
        );
        sock.on('open', () => resolve(sock));
        sock.on('error', reject);
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (
            msg.type === 'share_links_updated' &&
            msg.action === 'invalidated'
          ) {
            received.push(msg);
          }
        } catch {}
      });

      const deletedNames = [
        'share_bulk_1.txt',
        'share_bulk_2.txt',
        'share_bulk_3.txt',
      ];
      const untouchedName = 'share_bulk_untouched.txt';
      for (const name of [...deletedNames, untouchedName]) {
        fs.writeFileSync(path.join(UPLOADS_DIR, name), `content ${name}`);
      }

      const link1 = createShareLink({
        relPath: deletedNames[0],
        isDirectory: false,
        createdBy: { isHost: true },
      });
      const link2 = createShareLink({
        relPath: deletedNames[1],
        isDirectory: false,
        createdBy: { isHost: true },
      });
      const bundleLink = createShareLink({
        relPath: deletedNames[2],
        name: 'bulk-bundle',
        isDirectory: false,
        items: [
          {
            relPath: deletedNames[2],
            name: deletedNames[2],
            isDirectory: false,
            size: 10,
          },
          {
            relPath: untouchedName,
            name: untouchedName,
            isDirectory: false,
            size: 10,
          },
        ],
        createdBy: { isHost: true },
      });
      const unrelatedLink = createShareLink({
        relPath: untouchedName,
        isDirectory: false,
        createdBy: { isHost: true },
      });

      // Bulk delete all 3 linked files -> all 3 matching links revoked, exactly 1 broadcast
      const bulkRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: deletedNames }),
      });
      assert.equal(bulkRes.status, 200);
      const bulkData = await bulkRes.json();
      assert.equal(bulkData.deletedCount, 3);

      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(getShareLinkById(link1.id).revoked, true);
      assert.equal(getShareLinkById(link2.id).revoked, true);
      assert.equal(getShareLinkById(bundleLink.id).revoked, true);
      assert.equal(getShareLinkById(unrelatedLink.id).revoked, false);
      assert.equal(
        received.length,
        1,
        `Expected 1 batched share_links_updated event, got ${received.length}`,
      );

      // Bulk delete where all targets fail -> 0 additional invalidation broadcasts
      const failRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: ['missing_bulk_a.txt', 'missing_bulk_b.txt'],
        }),
      });
      assert.equal(failRes.status, 200);
      const failData = await failRes.json();
      assert.equal(failData.deletedCount, 0);

      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(received.length, 1);

      // Case-insensitive matching when stateStore.caseInsensitive is enabled
      stateStore.caseInsensitive = true;
      const mixedName = 'MixedCase_Bulk_Target.txt';
      fs.writeFileSync(path.join(UPLOADS_DIR, mixedName), 'mixed case');
      const mixedLink = createShareLink({
        relPath: mixedName.toLowerCase(),
        isDirectory: false,
        createdBy: { isHost: true },
      });

      const ciRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: [mixedName] }),
      });
      assert.equal(ciRes.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(getShareLinkById(mixedLink.id).revoked, true);
      assert.equal(received.length, 2);
    } finally {
      stateStore.caseInsensitive = prevCaseInsensitive;
      state.officeSecurity.enabled = prevSec;
      clearShareLinks();
      try {
        fs.unlinkSync(path.join(UPLOADS_DIR, 'share_bulk_untouched.txt'));
      } catch {}
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
