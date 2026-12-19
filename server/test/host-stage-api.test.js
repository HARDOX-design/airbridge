const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-host-stage-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const { getHostTokenFilePath } = require('../security/hostRuntimeToken');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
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
      } catch (_) {}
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
    const tokenFilePath = getHostTokenFilePath(process.env.AIRBRIDGE_DATA_DIR, port);

    const sourceRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'source-'));
    const singleFile = path.join(sourceRoot, 'dataset.csv');
    const folderDir = path.join(sourceRoot, 'bundle');
    const nestedDir = path.join(folderDir, 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(singleFile, 'id,value\n1,42\n');
    fs.writeFileSync(path.join(folderDir, 'readme.txt'), 'bundle readme');
    fs.writeFileSync(path.join(folderDir, '.hidden-secret'), 'should be skipped');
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
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=stage_peer_1&name=Phone&simulatePeer=1`);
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
      for (const badPath of ['../etc/passwd', `${sourceRoot}/../escape.txt`, 'relative/file.txt']) {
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
        body: JSON.stringify({ paths: [path.join(sourceRoot, 'does-not-exist.txt')] }),
      });
      assert.equal(missingRes.status, 404);

      // 10. Valid host-token request copies file + folder into UPLOADS_DIR and emits files_uploaded
      const broadcastPromise = waitForWsMessage(
        ws,
        (msg) => msg.type === 'files_uploaded' && Array.isArray(msg.files) && msg.files.length === 3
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

      assert.equal(fs.readFileSync(path.join(uploadsDir, 'dataset.csv'), 'utf8'), 'id,value\n1,42\n');
      assert.equal(fs.readFileSync(path.join(uploadsDir, 'bundle', 'readme.txt'), 'utf8'), 'bundle readme');
      assert.equal(fs.readFileSync(path.join(uploadsDir, 'bundle', 'nested', 'part.bin'), 'utf8'), 'nested binary payload');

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
});
