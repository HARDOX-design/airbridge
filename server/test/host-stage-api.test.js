const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-host-stage-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const { getHostTokenFilePath } = require('../security/hostRuntimeToken');
const {
  createShareLink,
  getShareLinkById,
  clearShareLinks,
} = require('../security/shareLinks');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (predicate(msg)) {
          cleanup();
          resolve(msg);
        }
      } catch {}
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

describe('POST /api/host/stage security & local staging', () => {
  it('writes a 0600 host runtime token file, stages local files/folders, broadcasts files_uploaded, and enforces strict security guardrails', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const tokenFilePath = getHostTokenFilePath(
      process.env.AIRBRIDGE_DATA_DIR,
      port,
    );

    const sourceRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'source-'));
    const singleFile = path.join(sourceRoot, 'dataset.csv');
    const folderDir = path.join(sourceRoot, 'bundle');
    const nestedDir = path.join(folderDir, 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(singleFile, 'id,value\n1,42\n');
    fs.writeFileSync(path.join(folderDir, 'readme.txt'), 'bundle readme');
    fs.writeFileSync(
      path.join(folderDir, '.hidden-secret'),
      'should be skipped',
    );
    fs.writeFileSync(path.join(nestedDir, 'part.bin'), 'nested binary payload');

    const hiddenTopLevel = path.join(sourceRoot, '.env');
    fs.writeFileSync(hiddenTopLevel, 'SECRET=1');

    const symlinkTarget = path.join(sourceRoot, 'link-to-dataset.csv');
    fs.symlinkSync(singleFile, symlinkTarget);

    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
    let ws = null;

    try {
      // 1. Runtime host token file exists with strict 0600 permissions and matches BOOT_HOST_SECRET
      const fd = fs.openSync(tokenFilePath, 'r');
      let tokenStat;
      let tokenRaw;
      try {
        tokenStat = fs.fstatSync(fd);
        tokenRaw = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      if (process.platform !== 'win32') {
        assert.equal(tokenStat.mode & 0o777, 0o600);
      }
      const tokenPayload = JSON.parse(tokenRaw);
      assert.equal(tokenPayload.token, BOOT_HOST_SECRET);
      assert.equal(tokenPayload.port, port);

      // Connect a WebSocket peer to observe files_uploaded broadcasts
      ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=stage_peer_1&name=Phone&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      // 2. Rejects unauthenticated loopback request without host token (403)
      const noTokenRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(noTokenRes.status, 403);

      // 3. Rejects invalid host token (403)
      const badTokenRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': '0'.repeat(64),
        },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(badTokenRes.status, 403);

      // 4. Rejects simulated remote peer even if host token header is supplied (403)
      const remotePeerRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          'X-AirBridge-Simulated-Peer': '1',
        },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(remotePeerRes.status, 403);

      // 5. Rejects cross-site browser requests (403)
      const crossSiteRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(crossSiteRes.status, 403);

      // 6. Rejects path traversal and relative paths (403)
      for (const badPath of [
        '../etc/passwd',
        `${sourceRoot}/../escape.txt`,
        'relative/file.txt',
      ]) {
        const traversalRes = await fetch(`${baseUrl}/api/host/stage`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ paths: [badPath] }),
        });
        assert.equal(traversalRes.status, 403, `Expected 403 for ${badPath}`);
      }

      // 7. Rejects top-level symlink and top-level hidden file (403)
      const symlinkRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [symlinkTarget] }),
      });
      assert.equal(symlinkRes.status, 403);

      const hiddenRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [hiddenTopLevel] }),
      });
      assert.equal(hiddenRes.status, 403);

      // 8. Rejects vault-boundary overlaps (UPLOADS_DIR itself or its ancestor) (403)
      const vaultSelfRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [uploadsDir] }),
      });
      assert.equal(vaultSelfRes.status, 403);

      const vaultAncestorRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [TEST_ROOT_DIR] }),
      });
      assert.equal(vaultAncestorRes.status, 403);

      // 9. Rejects missing source path with 404
      const missingRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [path.join(sourceRoot, 'does-not-exist.txt')],
        }),
      });
      assert.equal(missingRes.status, 404);

      // 10. Valid host-token request copies file + folder into UPLOADS_DIR and emits files_uploaded
      const broadcastPromise = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'files_uploaded' &&
          Array.isArray(msg.files) &&
          msg.files.length === 3,
      );

      const stageRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [singleFile, folderDir],
          sender: 'Host CLI',
        }),
      });
      assert.equal(stageRes.status, 200);
      const stageData = await stageRes.json();
      assert.equal(stageData.success, true);
      assert.equal(stageData.staged, true);
      assert.equal(stageData.files.length, 3);
      assert.deepEqual(stageData.skippedHidden, ['bundle/.hidden-secret']);

      const wsEvent = await broadcastPromise;
      assert.equal(wsEvent.sender, 'Host CLI');
      assert.equal(wsEvent.files.length, 3);

      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dataset.csv'), 'utf8'),
        'id,value\n1,42\n',
      );
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'bundle', 'readme.txt'), 'utf8'),
        'bundle readme',
      );
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'bundle', 'nested', 'part.bin'),
          'utf8',
        ),
        'nested binary payload',
      );

      // 11. Rejects staging a file that is already inside UPLOADS_DIR (403)
      const insideVaultRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [path.join(uploadsDir, 'dataset.csv')] }),
      });
      assert.equal(insideVaultRes.status, 403);

      // 12. Respects collision policy (auto_suffix creates "dataset (2).csv", skip skips existing)
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const suffixRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(suffixRes.status, 200);
      const suffixData = await suffixRes.json();
      assert.equal(suffixData.files[0].name, 'dataset (2).csv');

      stateStore.getState().roomSettings.collisionPolicy = 'skip';
      const skipRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [singleFile] }),
      });
      assert.equal(skipRes.status, 200);
      const skipData = await skipRes.json();
      assert.equal(skipData.files.length, 0);
      assert.equal(skipData.skippedFiles.length, 1);

      // 13. Rejects symlink planted inside UPLOADS_DIR destination
      const evilLinkDir = path.join(uploadsDir, 'evil_dest');
      const outsideDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'outside-'));
      fs.symlinkSync(outsideDir, evilLinkDir);
      const evilSrcDir = path.join(sourceRoot, 'evil_dest');
      fs.mkdirSync(evilSrcDir, { recursive: true });
      fs.writeFileSync(path.join(evilSrcDir, 'payload.txt'), 'escape');

      const destSymlinkRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [evilSrcDir] }),
      });
      assert.equal(destSymlinkRes.status, 403);
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }

    // 14. Runtime host token file is cleaned up on server close
    let existsAfterClose = true;
    try {
      fs.lstatSync(tokenFilePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') existsAfterClose = false;
    }
    assert.equal(existsAfterClose, false);
  });

  it('resolves concurrent duplicate collisions deterministically across auto_suffix, skip, and overwrite and preserves output order', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;

    const batchRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'concurrent-collisions-'),
    );
    const dirA = path.join(batchRoot, 'a');
    const dirB = path.join(batchRoot, 'b');
    const dirC = path.join(batchRoot, 'c');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const autoA = path.join(dirA, 'dup-auto.txt');
    const autoB = path.join(dirB, 'dup-auto.txt');
    const autoC = path.join(dirC, 'dup-auto.txt');
    fs.writeFileSync(autoA, 'auto-A');
    fs.writeFileSync(autoB, 'auto-B');
    fs.writeFileSync(autoC, 'auto-C');

    const skipA = path.join(dirA, 'dup-skip.txt');
    const skipB = path.join(dirB, 'dup-skip.txt');
    const skipC = path.join(dirC, 'dup-skip.txt');
    fs.writeFileSync(skipA, 'skip-A');
    fs.writeFileSync(skipB, 'skip-B');
    fs.writeFileSync(skipC, 'skip-C');

    const overA = path.join(dirA, 'dup-over.txt');
    const overB = path.join(dirB, 'dup-over.txt');
    const overC = path.join(dirC, 'dup-over.txt');
    fs.writeFileSync(overA, 'over-A');
    fs.writeFileSync(overB, 'over-B');
    fs.writeFileSync(overC, 'over-C');

    // Nested tree to verify deterministic pre-order DFS ordering of files and skippedHidden
    const treeRoot = path.join(batchRoot, 'ordered_tree');
    fs.mkdirSync(path.join(treeRoot, 'alpha', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(treeRoot, 'beta'), { recursive: true });
    fs.writeFileSync(path.join(treeRoot, '.root-hidden'), 'h0');
    fs.writeFileSync(path.join(treeRoot, 'alpha', '.a-hidden'), 'h1');
    fs.writeFileSync(path.join(treeRoot, 'alpha', 'a1.txt'), 'a1');
    fs.writeFileSync(path.join(treeRoot, 'alpha', 'sub', 's1.txt'), 's1');
    fs.writeFileSync(path.join(treeRoot, 'alpha', 'sub', 's2.txt'), 's2');
    fs.writeFileSync(path.join(treeRoot, 'beta', '.b-hidden'), 'h2');
    fs.writeFileSync(path.join(treeRoot, 'beta', 'b1.txt'), 'b1');
    fs.writeFileSync(path.join(treeRoot, 'z-last.txt'), 'z');

    try {
      // 1. auto_suffix: 3 duplicate names in one batch get deterministic sequential suffixes
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const autoRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [autoA, autoB, autoC] }),
      });
      assert.equal(autoRes.status, 200);
      const autoData = await autoRes.json();
      assert.deepEqual(
        autoData.files.map((f) => f.name),
        ['dup-auto.txt', 'dup-auto (2).txt', 'dup-auto (3).txt'],
      );
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dup-auto.txt'), 'utf8'),
        'auto-A',
      );
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dup-auto (2).txt'), 'utf8'),
        'auto-B',
      );
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dup-auto (3).txt'), 'utf8'),
        'auto-C',
      );

      // Second batch continues numbering deterministically from existing files on disk
      const autoRes2 = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [autoA, autoB] }),
      });
      assert.equal(autoRes2.status, 200);
      const autoData2 = await autoRes2.json();
      assert.deepEqual(
        autoData2.files.map((f) => f.name),
        ['dup-auto (4).txt', 'dup-auto (5).txt'],
      );

      // 2. skip: first file succeeds, subsequent duplicates in the same batch are skipped
      stateStore.getState().roomSettings.collisionPolicy = 'skip';
      const skipRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [skipA, skipB, skipC] }),
      });
      assert.equal(skipRes.status, 200);
      const skipData = await skipRes.json();
      assert.equal(skipData.files.length, 1);
      assert.equal(skipData.files[0].name, 'dup-skip.txt');
      assert.equal(skipData.skippedFiles.length, 2);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dup-skip.txt'), 'utf8'),
        'skip-A',
      );

      // 3. overwrite: serialized per destination path so last duplicate wins deterministically
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
      const overRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [overA, overB, overC] }),
      });
      assert.equal(overRes.status, 200);
      const overData = await overRes.json();
      assert.equal(overData.files.length, 3);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'dup-over.txt'), 'utf8'),
        'over-C',
      );

      // 4. Deterministic pre-order DFS ordering of files and skippedHidden
      const treeRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [treeRoot] }),
      });
      assert.equal(treeRes.status, 200);
      const treeData = await treeRes.json();
      assert.deepEqual(
        treeData.files.map((f) => f.relativePath),
        [
          'ordered_tree/alpha/a1.txt',
          'ordered_tree/alpha/sub/s1.txt',
          'ordered_tree/alpha/sub/s2.txt',
          'ordered_tree/beta/b1.txt',
          'ordered_tree/z-last.txt',
        ],
      );
      assert.deepEqual(treeData.skippedHidden, [
        'ordered_tree/.root-hidden',
        'ordered_tree/alpha/.a-hidden',
        'ordered_tree/beta/.b-hidden',
      ]);
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects symlinks planted at suffixed collision candidates and nested destination directories during concurrent staging', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;

    const symRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'concurrent-symlink-'),
    );
    const outsideDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'outside-target-'),
    );

    try {
      // 1. Symlink planted at auto_suffix candidate "sym_cand (2).txt"
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      fs.writeFileSync(path.join(uploadsDir, 'sym_cand.txt'), 'existing');
      const outsideFile = path.join(outsideDir, 'escaped.txt');
      fs.writeFileSync(outsideFile, 'do-not-touch');
      fs.symlinkSync(outsideFile, path.join(uploadsDir, 'sym_cand (2).txt'));

      const srcCand = path.join(symRoot, 'sym_cand.txt');
      fs.writeFileSync(srcCand, 'new-content');

      const candRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [srcCand] }),
      });
      assert.equal(candRes.status, 403);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'do-not-touch');

      // 2. Symlink planted at nested destination folder during a multi-file concurrent batch
      const nestedVaultDir = path.join(uploadsDir, 'multi_sym');
      fs.mkdirSync(nestedVaultDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(nestedVaultDir, 'escaped_sub'));

      const srcMulti = path.join(symRoot, 'multi_sym');
      fs.mkdirSync(path.join(srcMulti, 'ok_sub'), { recursive: true });
      fs.mkdirSync(path.join(srcMulti, 'escaped_sub'), { recursive: true });
      for (let i = 0; i < 20; i++) {
        fs.writeFileSync(
          path.join(srcMulti, 'ok_sub', `ok_${i}.txt`),
          `ok-${i}`,
        );
        fs.writeFileSync(
          path.join(srcMulti, 'escaped_sub', `bad_${i}.txt`),
          `bad-${i}`,
        );
      }

      const nestedSymRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [srcMulti] }),
      });
      assert.equal(nestedSymRes.status, 403);
      // Verify no staged files leaked into outsideDir
      const outsideEntries = fs.readdirSync(outsideDir);
      assert.deepEqual(outsideEntries, ['escaped.txt']);
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('invalidates affected share links in a single batched pass after targeted staging and emits one update notification', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;

    const batchRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'targeted-batch-'),
    );
    const targetDir = path.join(batchRoot, 'targeted_batch');
    fs.mkdirSync(path.join(targetDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'alpha.txt'), 'alpha');
    fs.writeFileSync(path.join(targetDir, 'sub', 'beta.txt'), 'beta');
    fs.writeFileSync(path.join(targetDir, 'gamma.txt'), 'gamma');
    fs.writeFileSync(path.join(targetDir, 'delta.txt'), 'delta');

    clearShareLinks();
    let ws = null;

    try {
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';

      const linkAlpha = createShareLink({
        relPath: 'targeted_batch/alpha.txt',
        name: 'alpha.txt',
        isDirectory: false,
        size: 5,
        fileCount: 1,
        expiresIn: '1h',
        createdBy: { deviceId: 'host', name: 'Host', isHost: true },
      });

      const linkBeta = createShareLink({
        relPath: 'targeted_batch/sub/beta.txt',
        name: 'beta.txt',
        isDirectory: false,
        size: 4,
        fileCount: 1,
        expiresIn: '1h',
        createdBy: { deviceId: 'host', name: 'Host', isHost: true },
      });

      const linkBundle = createShareLink({
        items: [
          {
            relPath: 'targeted_batch/gamma.txt',
            name: 'gamma.txt',
            isDirectory: false,
            size: 5,
            fileCount: 1,
          },
          {
            relPath: 'unrelated/keep.txt',
            name: 'keep.txt',
            isDirectory: false,
            size: 4,
            fileCount: 1,
          },
        ],
        name: 'Mixed Bundle',
        isDirectory: false,
        size: 9,
        fileCount: 2,
        expiresIn: '1h',
        createdBy: { deviceId: 'host', name: 'Host', isHost: true },
      });

      const linkUnrelated = createShareLink({
        relPath: 'unrelated/stay.txt',
        name: 'stay.txt',
        isDirectory: false,
        size: 4,
        fileCount: 1,
        expiresIn: '1h',
        createdBy: { deviceId: 'host', name: 'Host', isHost: true },
      });

      const linkReceive = createShareLink({
        mode: 'receive',
        name: 'Drop Box',
        dropFolder: 'Drops',
        expiresIn: '1h',
        createdBy: { deviceId: 'host', name: 'Host', isHost: true },
      });

      ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=host_observer&name=Host`,
      );
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      const invalidatedEvents = [];
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (
            msg.type === 'share_links_updated' &&
            msg.action === 'invalidated'
          ) {
            invalidatedEvents.push(msg);
          }
        } catch {}
      });

      const res = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [targetDir],
          recipients: ['peer_target'],
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.files.length, 4);
      assert.ok(data.files.every((f) => f.targeted === true));

      // Wait briefly for WebSocket broadcast delivery
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(getShareLinkById(linkAlpha.id).revoked, true);
      assert.equal(
        getShareLinkById(linkAlpha.id).revokedReason,
        'target_removed',
      );
      assert.equal(getShareLinkById(linkBeta.id).revoked, true);
      assert.equal(getShareLinkById(linkBundle.id).revoked, true);
      assert.equal(getShareLinkById(linkUnrelated.id).revoked, false);
      assert.equal(getShareLinkById(linkReceive.id).revoked, false);

      assert.equal(
        invalidatedEvents.length,
        1,
        `Expected a single batched share_links_updated notification, got ${invalidatedEvents.length}`,
      );
    } finally {
      clearShareLinks();
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('validates excludePatterns bounds/syntax and filters excluded directories and globs during local staging', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const sourceRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'exclude-stage-'),
    );
    const repoDir = path.join(sourceRoot, 'monorepo');
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(repoDir, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'dist', 'assets'), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, 'node_modules', 'pkg', 'index.js'),
      'should be pruned',
    );
    fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'console.log(1);');
    fs.writeFileSync(path.join(repoDir, 'src', 'cache.tmp'), 'temporary');
    fs.writeFileSync(
      path.join(repoDir, 'src', 'utils', 'helper.js'),
      'module.exports = {};',
    );
    fs.writeFileSync(
      path.join(repoDir, 'dist', 'assets', 'bundle.js'),
      'bundled',
    );

    try {
      // 1. Rejects non-array excludePatterns
      const nonArrayRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [repoDir],
          excludePatterns: 'node_modules',
        }),
      });
      assert.equal(nonArrayRes.status, 400);

      // 2. Rejects excessive pattern count and oversized patterns
      const tooManyRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [repoDir],
          excludePatterns: Array.from({ length: 205 }, (_, i) => `pat_${i}`),
        }),
      });
      assert.equal(tooManyRes.status, 400);

      const tooLongRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [repoDir],
          excludePatterns: ['a'.repeat(300)],
        }),
      });
      assert.equal(tooLongRes.status, 400);

      const traversalPatRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [repoDir],
          excludePatterns: ['../secret'],
        }),
      });
      assert.equal(traversalPatRes.status, 400);

      // 3. Applies valid excludePatterns and returns excludePatternsApplied: true
      const stageRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [repoDir],
          excludePatterns: ['node_modules', '*.tmp', 'dist/**'],
        }),
      });
      assert.equal(stageRes.status, 200);
      const data = await stageRes.json();
      assert.equal(data.staged, true);
      assert.equal(data.excludePatternsApplied, true);
      assert.ok(data.excludedCount >= 3);

      const relPaths = data.files.map((f) => f.relativePath).sort();
      assert.deepEqual(relPaths, [
        'monorepo/src/app.js',
        'monorepo/src/utils/helper.js',
      ]);
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'monorepo', 'node_modules')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'monorepo', 'src', 'cache.tmp')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'monorepo', 'dist')),
        false,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('preserves exact first-error precedence across concurrent input paths and merges multi-path walks in input order', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;

    const batchRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'concurrent-walk-'),
    );
    const validFile = path.join(batchRoot, 'valid.txt');
    fs.writeFileSync(validFile, 'ok');
    const missingFile = path.join(batchRoot, 'does-not-exist.txt');
    const symFile = path.join(batchRoot, 'sym-input.txt');
    fs.symlinkSync(validFile, symFile);

    const origLstat = fs.promises.lstat;
    const origReaddir = fs.promises.readdir;

    try {
      // 1. Missing path (404) at index 0 must win over symlink (403) at index 1 even when index 0 is slower
      fs.promises.lstat = async function delayedLstat(target, ...args) {
        if (String(target) === missingFile) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return origLstat.call(this, target, ...args);
      };

      const res404First = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [missingFile, symFile] }),
      });
      assert.equal(res404First.status, 404);

      // 2. Symlink (403) at index 0 must win over missing path (404) at index 1 even when index 0 is slower
      fs.promises.lstat = async function delayedSymLstat(target, ...args) {
        if (String(target) === symFile) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return origLstat.call(this, target, ...args);
      };

      const res403First = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [symFile, missingFile] }),
      });
      assert.equal(res403First.status, 403);

      // Restore lstat before multi-path ordering and readdir tests
      fs.promises.lstat = origLstat;

      // 3. Multi-path concurrent walking merges files and skippedHidden strictly in original input order
      const multiPaths = [];
      const expectedRelPaths = [];
      const expectedHidden = [];
      for (let i = 0; i < 24; i++) {
        const idx = String(i).padStart(2, '0');
        if (i % 3 === 0) {
          const dir = path.join(batchRoot, `dir_${idx}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, '.dot'), 'h');
          fs.writeFileSync(path.join(dir, 'a.txt'), `a-${idx}`);
          fs.writeFileSync(path.join(dir, 'b.txt'), `b-${idx}`);
          multiPaths.push(dir);
          expectedRelPaths.push(`dir_${idx}/a.txt`, `dir_${idx}/b.txt`);
          expectedHidden.push(`dir_${idx}/.dot`);
        } else {
          const f = path.join(batchRoot, `file_${idx}.txt`);
          fs.writeFileSync(f, `f-${idx}`);
          multiPaths.push(f);
          expectedRelPaths.push(`file_${idx}.txt`);
        }
      }

      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const multiRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: multiPaths }),
      });
      assert.equal(multiRes.status, 200);
      const multiData = await multiRes.json();
      assert.deepEqual(
        multiData.files.map((f) => f.relativePath),
        expectedRelPaths,
      );
      assert.deepEqual(multiData.skippedHidden, expectedHidden);

      // 4. Re-staging colliding files calls readdir once on uploadsDir
      const resolvedUploads = fs.realpathSync(uploadsDir);
      let uploadsReaddirCount = 0;
      fs.promises.readdir = async function countingReaddir(target, ...args) {
        let resolvedTarget = path.resolve(String(target));
        try {
          resolvedTarget = fs.realpathSync(resolvedTarget);
        } catch {
          // keep resolved path if missing
        }
        if (resolvedTarget === resolvedUploads) {
          uploadsReaddirCount += 1;
        }
        return origReaddir.call(this, target, ...args);
      };

      const collidingFiles = multiPaths.filter((p) => p.endsWith('.txt'));
      const restageRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: collidingFiles }),
      });
      assert.equal(restageRes.status, 200);
      const restageData = await restageRes.json();
      assert.equal(restageData.files.length, collidingFiles.length);
      assert.ok(
        restageData.files.every((f) => f.name.endsWith(' (2).txt')),
        'Expected every re-staged file to receive (2) suffix',
      );
      assert.equal(
        uploadsReaddirCount,
        1,
        `Expected 1 readdir on uploadsDir for colliding batch, got ${uploadsReaddirCount}`,
      );

      // 5. MAX_STAGE_FILES (20,000) concurrent walk abort returns 413 without unhandled rejections
      fs.promises.readdir = origReaddir;
      const hugeDirA = path.join(batchRoot, 'huge_a');
      const hugeDirB = path.join(batchRoot, 'huge_b');
      fs.mkdirSync(hugeDirA, { recursive: true });
      fs.mkdirSync(hugeDirB, { recursive: true });

      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      const fakeFileDirent = (name) => ({
        name,
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      });
      const fakeFileStat = {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
        size: 1,
      };

      try {
        fs.promises.readdir = async function hugeReaddir(target, ...args) {
          const resolved = path.resolve(String(target));
          if (resolved === hugeDirA || resolved === hugeDirB) {
            return Array.from({ length: 10500 }, (_, i) =>
              fakeFileDirent(`f_${i}.txt`),
            );
          }
          return origReaddir.call(this, target, ...args);
        };
        fs.promises.lstat = async function hugeLstat(target, ...args) {
          const s = String(target);
          if (
            s.startsWith(hugeDirA + path.sep) ||
            s.startsWith(hugeDirB + path.sep)
          ) {
            return fakeFileStat;
          }
          return origLstat.call(this, target, ...args);
        };

        const limitRes = await fetch(`${baseUrl}/api/host/stage`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ paths: [hugeDirA, hugeDirB] }),
        });
        assert.equal(limitRes.status, 413);
        assert.equal(
          unhandled.length,
          0,
          'Expected no unhandled rejections during concurrent MAX_STAGE_FILES abort',
        );
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      fs.promises.lstat = origLstat;
      fs.promises.readdir = origReaddir;
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('reports skippedSymlinks when staging a directory containing symbolic links', async () => {
    const dirRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'stage-symlinks-'));
    const folder = path.join(dirRoot, 'sym-bundle');
    fs.mkdirSync(path.join(folder, 'nested'), { recursive: true });
    const regularFile = path.join(folder, 'note.txt');
    fs.writeFileSync(regularFile, 'hello');
    fs.symlinkSync(regularFile, path.join(folder, 'root-link.txt'));
    fs.symlinkSync(regularFile, path.join(folder, 'nested', 'nested-link.txt'));

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const stageRes = await fetch(`${baseUrl}/api/host/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paths: [folder] }),
      });
      assert.equal(stageRes.status, 200);
      const stageData = await stageRes.json();
      assert.equal(stageData.success, true);
      assert.equal(stageData.files.length, 1);
      assert.equal(stageData.files[0].relativePath, 'sym-bundle/note.txt');
      assert.deepEqual(stageData.skippedSymlinks, [
        'sym-bundle/nested/nested-link.txt',
        'sym-bundle/root-link.txt',
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
