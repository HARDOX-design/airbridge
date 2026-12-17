const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-targeted-iso-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { StateStore } = require('../lib/stateStore');
const { isClientPermittedForFile, issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function peerHeaders(deviceId) {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
  };
}

describe('Targeted File Vault-Relative Path Isolation', () => {
  it('prevents /api/upload nested basename collision from overwriting root targeted metadata', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1. Peer A uploads root marker.txt targeted to dev_peer_a
      const formA = new FormData();
      formA.append('recipients', JSON.stringify(['dev_peer_a']));
      formA.append('files', new Blob(['secret-from-peer-a']), 'marker.txt');
      const uploadA = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: formA,
      });
      assert.equal(uploadA.status, 200);

      // 2. Peer B uploads nested sub/marker.txt targeted to dev_peer_b
      const formB = new FormData();
      formB.append('paths', JSON.stringify(['sub/marker.txt']));
      formB.append('recipients', JSON.stringify(['dev_peer_b']));
      formB.append('files', new Blob(['nested-from-peer-b']), 'marker.txt');
      const uploadB = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: formB,
      });
      assert.equal(uploadB.status, 200);

      // Metadata keys must remain isolated by vault-relative path
      assert.deepEqual(stateStore.getTargetedFile('marker.txt')?.recipientIds, ['dev_peer_a']);
      assert.deepEqual(stateStore.getTargetedFile('sub/marker.txt')?.recipientIds, ['dev_peer_b']);

      // 3. Peer B must receive HTTP 403 on GET, ranged GET, raw GET, and DELETE of root marker.txt
      const getRootAsB = await fetch(`${baseUrl}/api/files/marker.txt`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(getRootAsB.status, 403);

      const getRangedAsB = await fetch(`${baseUrl}/api/files-ranged/marker.txt`, {
        headers: { ...peerHeaders('dev_peer_b'), Range: 'bytes=0-5' },
      });
      assert.equal(getRangedAsB.status, 403);

      const getRawAsB = await fetch(`${baseUrl}/api/files-raw/marker.txt`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(getRawAsB.status, 403);

      const deleteRootAsB = await fetch(`${baseUrl}/api/files/marker.txt`, {
        method: 'DELETE',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(deleteRootAsB.status, 403);

      const postDeleteRootAsB = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { ...peerHeaders('dev_peer_b'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'marker.txt' }),
      });
      assert.equal(postDeleteRootAsB.status, 403);

      const bulkDeleteRootAsB = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { ...peerHeaders('dev_peer_b'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: ['marker.txt'] }),
      });
      assert.equal(bulkDeleteRootAsB.status, 200);
      const bulkResult = await bulkDeleteRootAsB.json();
      assert.equal(bulkResult.deletedCount, 0);
      assert.equal(bulkResult.errors[0]?.error, 'Forbidden');

      // Peer B's file listing must hide root marker.txt
      const listAsB = await fetch(`${baseUrl}/api/files`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(listAsB.status, 200);
      const listDataB = await listAsB.json();
      assert.equal(listDataB.files.some((f) => f.name === 'marker.txt'), false);

      // Peer B can read its own nested file, while Peer A cannot
      const getNestedAsB = await fetch(`${baseUrl}/api/files/sub/marker.txt`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(getNestedAsB.status, 200);
      assert.equal(await getNestedAsB.text(), 'nested-from-peer-b');

      const getNestedAsA = await fetch(`${baseUrl}/api/files/sub/marker.txt`, { headers: peerHeaders('dev_peer_a') });
      assert.equal(getNestedAsA.status, 403);

      // Peer A can still read root marker.txt
      const getRootAsA = await fetch(`${baseUrl}/api/files/marker.txt`, { headers: peerHeaders('dev_peer_a') });
      assert.equal(getRootAsA.status, 200);
      assert.equal(await getRootAsA.text(), 'secret-from-peer-a');

      // Deleting sub/marker.txt removes only nested metadata and keeps root marker.txt protected
      const deleteNestedAsB = await fetch(`${baseUrl}/api/files/sub/marker.txt`, {
        method: 'DELETE',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(deleteNestedAsB.status, 200);
      assert.equal(stateStore.getTargetedFile('sub/marker.txt'), null);
      assert.deepEqual(stateStore.getTargetedFile('marker.txt')?.recipientIds, ['dev_peer_a']);

      const getRootAfterDeleteAsB = await fetch(`${baseUrl}/api/files/marker.txt`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(getRootAfterDeleteAsB.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('prevents /api/upload-parallel nested basename collision from overwriting root targeted metadata', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const payloadA = 'parallel-secret-a';
      const formA = new FormData();
      for (const [k, v] of Object.entries({
        fileId: 'parallel_root_a',
        chunkIndex: '0',
        totalChunks: '1',
        chunkSize: String(payloadA.length),
        fileSize: String(payloadA.length),
        filename: 'parallel_marker.txt',
        relativePath: 'parallel_marker.txt',
        recipients: JSON.stringify(['dev_peer_a']),
      })) formA.append(k, v);
      formA.append('chunk', new Blob([payloadA]), 'parallel_marker.txt');
      const uploadA = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: formA,
      });
      assert.equal(uploadA.status, 200);
      assert.equal((await uploadA.json()).completed, true);

      const payloadB = 'parallel-nested-b';
      const formB = new FormData();
      for (const [k, v] of Object.entries({
        fileId: 'parallel_nested_b',
        chunkIndex: '0',
        totalChunks: '1',
        chunkSize: String(payloadB.length),
        fileSize: String(payloadB.length),
        filename: 'parallel_marker.txt',
        relativePath: 'nested_parallel/parallel_marker.txt',
        recipients: JSON.stringify(['dev_peer_b']),
      })) formB.append(k, v);
      formB.append('chunk', new Blob([payloadB]), 'parallel_marker.txt');
      const uploadB = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: formB,
      });
      assert.equal(uploadB.status, 200);
      assert.equal((await uploadB.json()).completed, true);

      assert.deepEqual(stateStore.getTargetedFile('parallel_marker.txt')?.recipientIds, ['dev_peer_a']);
      assert.deepEqual(stateStore.getTargetedFile('nested_parallel/parallel_marker.txt')?.recipientIds, ['dev_peer_b']);

      assert.equal((await fetch(`${baseUrl}/api/files/parallel_marker.txt`, { headers: peerHeaders('dev_peer_b') })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/files/parallel_marker.txt`, { method: 'DELETE', headers: peerHeaders('dev_peer_b') })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/files/nested_parallel/parallel_marker.txt`, { headers: peerHeaders('dev_peer_a') })).status, 403);

      const okB = await fetch(`${baseUrl}/api/files/nested_parallel/parallel_marker.txt`, { headers: peerHeaders('dev_peer_b') });
      assert.equal(okB.status, 200);
      assert.equal(await okB.text(), payloadB);

      const okA = await fetch(`${baseUrl}/api/files/parallel_marker.txt`, { headers: peerHeaders('dev_peer_a') });
      assert.equal(okA.status, 200);
      assert.equal(await okA.text(), payloadA);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('removes child targeted keys when deleting a folder while keeping root targeted files protected', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const formA = new FormData();
      formA.append('recipients', JSON.stringify(['dev_peer_a']));
      formA.append('files', new Blob(['root-report']), 'report.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: formA,
      })).status, 200);

      const formB = new FormData();
      formB.append('paths', JSON.stringify(['folder_del/report.txt', 'folder_del/deep/note.txt']));
      formB.append('recipients', JSON.stringify(['dev_peer_b']));
      formB.append('files', new Blob(['nested-report']), 'report.txt');
      formB.append('files', new Blob(['deep-note']), 'note.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: formB,
      })).status, 200);

      assert.deepEqual(stateStore.getTargetedFile('folder_del/report.txt')?.recipientIds, ['dev_peer_b']);
      assert.deepEqual(stateStore.getTargetedFile('folder_del/deep/note.txt')?.recipientIds, ['dev_peer_b']);

      // Peer B deletes its own folder
      const delFolder = await fetch(`${baseUrl}/api/files/folder_del`, {
        method: 'DELETE',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(delFolder.status, 200);

      // Child targeted entries should be cleaned up; root report.txt must stay protected
      assert.equal(stateStore.getTargetedFile('folder_del/report.txt'), null);
      assert.equal(stateStore.getTargetedFile('folder_del/deep/note.txt'), null);
      assert.deepEqual(stateStore.getTargetedFile('report.txt')?.recipientIds, ['dev_peer_a']);
      assert.equal((await fetch(`${baseUrl}/api/files/report.txt`, { headers: peerHeaders('dev_peer_b') })).status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('denies case-variant targeted file and folder requests in case-insensitive mode', async () => {
    const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-ci-auth-'));
    try {
      const store = new StateStore({
        appDataDir,
        caseInsensitive: true,
        compactDebounceMs: 60000,
      });
      store.setTargetedFile('CanaryFile.txt', {
        recipientIds: ['dev_recipient_a'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: Date.now() - 60000,
      });
      store.setTargetedFile('SecretFolder/CanaryFile.txt', {
        recipientIds: ['dev_recipient_a'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });

      const makeReq = (deviceId) => ({
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': deviceId,
          'x-airbridge-device-token': issueDeviceToken(deviceId),
        },
        socket: { remoteAddress: '127.0.0.1' },
      });

      const unauthorizedReq = makeReq('dev_unauthorized');
      const authorizedReq = makeReq('dev_recipient_a');

      // Unauthorized peer must be denied across all case variants
      assert.equal(isClientPermittedForFile(unauthorizedReq, store, 'canaryfile.txt').permitted, false);
      assert.equal(isClientPermittedForFile(unauthorizedReq, store, 'CANARYFILE.TXT').permitted, false);
      assert.equal(isClientPermittedForFile(unauthorizedReq, store, 'secretfolder/CanaryFile.txt').permitted, false);
      assert.equal(isClientPermittedForFile(unauthorizedReq, store, 'SECRETFOLDER/canaryfile.txt').permitted, false);

      // Expired file is denied even for the authorized recipient on case-variant paths
      const expiredCheck = isClientPermittedForFile(authorizedReq, store, 'canaryfile.txt');
      assert.equal(expiredCheck.permitted, false);
      assert.match(expiredCheck.reason, /expired/i);

      // Authorized recipient is permitted for active nested file and receives canonical targetKey
      const allowedCheck = isClientPermittedForFile(authorizedReq, store, 'secretfolder/CanaryFile.txt');
      assert.equal(allowedCheck.permitted, true);
      assert.equal(allowedCheck.targetKey, 'secretfolder/canaryfile.txt');

      // Download quota enforcement and active grant lookup use the same canonical key across case variants
      await store.recordTargetedDownload('SECRETFOLDER/CANARYFILE.TXT');
      const seenGrantKeys = [];
      const mockHasGrant = (_req, targetKey) => {
        seenGrantKeys.push(targetKey);
        return targetKey === 'secretfolder/canaryfile.txt';
      };

      const deniedWithoutGrant = isClientPermittedForFile(authorizedReq, store, 'SecretFolder/canaryfile.txt');
      assert.equal(deniedWithoutGrant.permitted, false);
      assert.match(deniedWithoutGrant.reason, /limit/i);

      const allowedWithGrant = isClientPermittedForFile(authorizedReq, store, 'SECRETFOLDER/CanaryFile.TXT', mockHasGrant);
      assert.equal(allowedWithGrant.permitted, true);
      assert.deepEqual(seenGrantKeys, ['secretfolder/canaryfile.txt']);
    } finally {
      fs.rmSync(appDataDir, { recursive: true, force: true });
    }
  });

  it('computes filtered folder byte size from permitted entries only in GET /api/files', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Upload public file (10 bytes) into mixed/
      const publicForm = new FormData();
      publicForm.append('paths', JSON.stringify(['mixed/public.txt']));
      publicForm.append('files', new Blob(['0123456789']), 'public.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: publicForm,
      })).status, 200);

      // Upload targeted file (1000 bytes) into mixed/ targeted to dev_recipient_a
      const privateForm = new FormData();
      privateForm.append('paths', JSON.stringify(['mixed/private.txt']));
      privateForm.append('recipients', JSON.stringify(['dev_recipient_a']));
      privateForm.append('files', new Blob(['x'.repeat(1000)]), 'private.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: privateForm,
      })).status, 200);

      // Upload nested public + targeted files into mixed_nested/ and an all-excluded folder hidden_only/
      const nestedPublicForm = new FormData();
      nestedPublicForm.append('paths', JSON.stringify(['mixed_nested/sub/public.txt']));
      nestedPublicForm.append('files', new Blob(['a'.repeat(25)]), 'public.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: nestedPublicForm,
      })).status, 200);

      const nestedPrivateForm = new FormData();
      nestedPrivateForm.append('paths', JSON.stringify(['mixed_nested/sub/private.txt', 'hidden_only/secret.txt']));
      nestedPrivateForm.append('recipients', JSON.stringify(['dev_recipient_a']));
      nestedPrivateForm.append('files', new Blob(['b'.repeat(500)]), 'private.txt');
      nestedPrivateForm.append('files', new Blob(['c'.repeat(100)]), 'secret.txt');
      assert.equal((await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: nestedPrivateForm,
      })).status, 200);

      // Host sees unfiltered counts and sizes
      const hostRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(hostRes.status, 200);
      const hostFiles = (await hostRes.json()).files;
      const hostMixed = hostFiles.find((f) => f.name === 'mixed');
      assert.equal(hostMixed?.fileCount, 2);
      assert.equal(hostMixed?.size, 1010);
      const hostNested = hostFiles.find((f) => f.name === 'mixed_nested');
      assert.equal(hostNested?.fileCount, 2);
      assert.equal(hostNested?.size, 525);
      const hostHidden = hostFiles.find((f) => f.name === 'hidden_only');
      assert.equal(hostHidden?.fileCount, 1);
      assert.equal(hostHidden?.size, 100);

      // Permitted recipient sees unfiltered counts and sizes
      const recipientRes = await fetch(`${baseUrl}/api/files`, { headers: peerHeaders('dev_recipient_a') });
      assert.equal(recipientRes.status, 200);
      const recipientFiles = (await recipientRes.json()).files;
      const recipientMixed = recipientFiles.find((f) => f.name === 'mixed');
      assert.equal(recipientMixed?.fileCount, 2);
      assert.equal(recipientMixed?.size, 1010);
      const recipientNested = recipientFiles.find((f) => f.name === 'mixed_nested');
      assert.equal(recipientNested?.fileCount, 2);
      assert.equal(recipientNested?.size, 525);
      const recipientHidden = recipientFiles.find((f) => f.name === 'hidden_only');
      assert.equal(recipientHidden?.fileCount, 1);
      assert.equal(recipientHidden?.size, 100);

      // Unauthorized peer sees only permitted fileCount and summed permitted size, and does not see all-excluded folders
      const otherRes = await fetch(`${baseUrl}/api/files`, { headers: peerHeaders('dev_other') });
      assert.equal(otherRes.status, 200);
      const otherFiles = (await otherRes.json()).files;
      const otherMixed = otherFiles.find((f) => f.name === 'mixed');
      assert.equal(otherMixed?.fileCount, 1);
      assert.equal(otherMixed?.size, 10);
      const otherNested = otherFiles.find((f) => f.name === 'mixed_nested');
      assert.equal(otherNested?.fileCount, 1);
      assert.equal(otherNested?.size, 25);
      assert.equal(otherFiles.some((f) => f.name === 'hidden_only'), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
