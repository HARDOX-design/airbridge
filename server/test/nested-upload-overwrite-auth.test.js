const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-nested-overwrite-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function peerHeaders(deviceId) {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
  };
}

async function uploadNested(
  baseUrl,
  relPath,
  content,
  {
    headers = {},
    recipients = null,
    endpoint = '/api/upload',
    fieldName = 'files',
  } = {},
) {
  const form = new FormData();
  form.append('paths', JSON.stringify([relPath]));
  if (recipients) {
    form.append('recipients', JSON.stringify(recipients));
  }
  form.append(fieldName, new Blob([content]), path.basename(relPath));
  return fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers,
    body: form,
  });
}

async function uploadParallelChunk(
  baseUrl,
  {
    fileId,
    chunkIndex = 0,
    totalChunks = 1,
    chunkSize,
    filename,
    relativePath,
    fileSize,
    payload,
    recipients = null,
    headers = {},
  },
) {
  const buf = Buffer.from(payload);
  const form = new FormData();
  const fields = {
    fileId,
    chunkIndex: String(chunkIndex),
    totalChunks: String(totalChunks),
    chunkSize: String(chunkSize ?? buf.length),
    filename: filename || path.basename(relativePath),
    relativePath,
    fileSize: String(fileSize ?? buf.length),
  };
  for (const [k, v] of Object.entries(fields)) {
    form.append(k, v);
  }
  if (recipients) {
    form.append('recipients', JSON.stringify(recipients));
  }
  form.append('chunk', new Blob([buf]), fields.filename);
  return fetch(`${baseUrl}/api/upload-parallel`, {
    method: 'POST',
    headers,
    body: form,
  });
}

describe('Nested Upload Overwrite Authorization', () => {
  it('blocks unauthorized peers from overwriting targeted nested files via upload, upload-snap, and upload-parallel', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // Peer A uploads targeted nested files via /api/upload and /api/upload-parallel
      const uploadRes = await uploadNested(
        baseUrl,
        'team/marker.txt',
        'original_marker_payload',
        {
          headers: peerHeaders('dev_peer_a'),
          recipients: ['dev_peer_a'],
        },
      );
      assert.equal(uploadRes.status, 200);

      const parallelRes = await uploadParallelChunk(baseUrl, {
        fileId: 'peer_a_parallel_1',
        relativePath: 'team/marker_parallel.txt',
        payload: 'original_parallel_payload',
        recipients: ['dev_peer_a'],
        headers: peerHeaders('dev_peer_a'),
      });
      assert.equal(parallelRes.status, 200);
      assert.equal((await parallelRes.json()).completed, true);

      // Baseline: Peer B is denied GET and DELETE on Peer A's targeted file
      const getDenied = await fetch(`${baseUrl}/api/files/team/marker.txt`, {
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(getDenied.status, 403);

      const delDenied = await fetch(`${baseUrl}/api/files/team/marker.txt`, {
        method: 'DELETE',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(delDenied.status, 403);

      // Peer B attempts overwrite via POST /api/upload
      const tamperUpload = await uploadNested(
        baseUrl,
        'team/marker.txt',
        'tampered_via_upload',
        {
          headers: peerHeaders('dev_peer_b'),
          recipients: ['dev_peer_b'],
        },
      );
      assert.equal(tamperUpload.status, 403);

      // Peer B attempts overwrite via non-normalized relative path in POST /api/upload
      const tamperDotUpload = await uploadNested(
        baseUrl,
        'team/./marker.txt',
        'tampered_via_dot',
        {
          headers: peerHeaders('dev_peer_b'),
        },
      );
      assert.equal(tamperDotUpload.status, 403);

      // Peer B attempts overwrite via POST /api/upload-snap
      const tamperSnap = await uploadNested(
        baseUrl,
        'team/marker.txt',
        'tampered_via_snap',
        {
          headers: peerHeaders('dev_peer_b'),
          endpoint: '/api/upload-snap',
          fieldName: 'file',
        },
      );
      assert.equal(tamperSnap.status, 403);

      // Peer B attempts overwrite via POST /api/upload-parallel
      const tamperParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'peer_b_tamper_1',
        relativePath: 'team/marker_parallel.txt',
        payload: 'tampered_via_parallel',
        recipients: ['dev_peer_b'],
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(tamperParallel.status, 403);

      // Verify no orphaned .part files were created in team/
      const teamEntries = fs.readdirSync(path.join(UPLOADS_DIR, 'team'));
      assert.equal(
        teamEntries.some((name) => name.endsWith('.part')),
        false,
      );

      // Verify Peer A still reads original payloads and targeted metadata is untouched
      const readMarker = await fetch(`${baseUrl}/api/files/team/marker.txt`, {
        headers: peerHeaders('dev_peer_a'),
      });
      assert.equal(readMarker.status, 200);
      assert.equal(await readMarker.text(), 'original_marker_payload');

      const readParallel = await fetch(
        `${baseUrl}/api/files/team/marker_parallel.txt`,
        {
          headers: peerHeaders('dev_peer_a'),
        },
      );
      assert.equal(readParallel.status, 200);
      assert.equal(await readParallel.text(), 'original_parallel_payload');

      assert.deepEqual(
        stateStore.getTargetedFile('team/marker.txt').recipientIds,
        ['dev_peer_a'],
      );
      assert.deepEqual(
        stateStore.getTargetedFile('team/marker_parallel.txt').recipientIds,
        ['dev_peer_a'],
      );
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('re-checks authorization during upload-parallel finalization and cleans up part files on TOCTOU race', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      // Peer B starts a 2-chunk upload before team/race.txt exists
      const chunk0 = await uploadParallelChunk(baseUrl, {
        fileId: 'peer_b_race_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        fileSize: 8,
        relativePath: 'team/race.txt',
        payload: 'evl1',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(chunk0.status, 200);

      // Meanwhile Peer A creates targeted team/race.txt
      const peerAUpload = await uploadNested(
        baseUrl,
        'team/race.txt',
        'peer_a_race_payload',
        {
          headers: peerHeaders('dev_peer_a'),
          recipients: ['dev_peer_a'],
        },
      );
      assert.equal(peerAUpload.status, 200);

      // Peer B sends the final chunk -> must be rejected at finalization with HTTP 403
      const chunk1 = await uploadParallelChunk(baseUrl, {
        fileId: 'peer_b_race_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        fileSize: 8,
        relativePath: 'team/race.txt',
        payload: 'evl2',
        recipients: ['dev_peer_b'],
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(chunk1.status, 403);

      // Part file must be cleaned up and original file must remain intact
      const partPath = path.join(
        UPLOADS_DIR,
        'team',
        '.race.txt.peer_b_race_1.part',
      );
      assert.equal(fs.existsSync(partPath), false);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'team', 'race.txt'), 'utf8'),
        'peer_a_race_payload',
      );
      assert.deepEqual(
        stateStore.getTargetedFile('team/race.txt').recipientIds,
        ['dev_peer_a'],
      );
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('blocks peers from overwriting expired or download-limited targeted nested files', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      fs.mkdirSync(path.join(UPLOADS_DIR, 'ephemeral'), { recursive: true });
      const expiredPath = path.join(UPLOADS_DIR, 'ephemeral', 'expired.txt');
      fs.writeFileSync(expiredPath, 'expired_original');
      stateStore.setTargetedFile('ephemeral/expired.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: Date.now() - 60_000,
      });

      const limitedPath = path.join(UPLOADS_DIR, 'ephemeral', 'limited.txt');
      fs.writeFileSync(limitedPath, 'limited_original');
      stateStore.setTargetedFile('ephemeral/limited.txt', {
        recipientIds: [],
        maxDownloads: 1,
        downloadCount: 1,
        expiresAt: null,
      });

      const expiredUpload = await uploadNested(
        baseUrl,
        'ephemeral/expired.txt',
        'overwrite_attempt',
        {
          headers: peerHeaders('dev_peer_b'),
        },
      );
      assert.equal(expiredUpload.status, 403);

      const expiredParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'expired_parallel_1',
        relativePath: 'ephemeral/expired.txt',
        payload: 'overwrite_attempt',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(expiredParallel.status, 403);

      const limitedUpload = await uploadNested(
        baseUrl,
        'ephemeral/limited.txt',
        'overwrite_attempt',
        {
          headers: peerHeaders('dev_peer_b'),
        },
      );
      assert.equal(limitedUpload.status, 403);

      const limitedParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'limited_parallel_1',
        relativePath: 'ephemeral/limited.txt',
        payload: 'overwrite_attempt',
        headers: peerHeaders('dev_peer_b'),
      });
      assert.equal(limitedParallel.status, 403);

      assert.equal(fs.readFileSync(expiredPath, 'utf8'), 'expired_original');
      assert.equal(fs.readFileSync(limitedPath, 'utf8'), 'limited_original');

      // Host can still overwrite expired targeted files when collisionPolicy is overwrite
      const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
      try {
        const hostOverwrite = await uploadNested(
          baseUrl,
          'ephemeral/expired.txt',
          'host_updated',
        );
        assert.equal(hostOverwrite.status, 200);
        assert.equal(fs.readFileSync(expiredPath, 'utf8'), 'host_updated');
      } finally {
        stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      }
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('preserves authorized recipient overwrites, host overwrites, untargeted folder sync, and root collision renaming', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
    try {
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
      // Authorized recipient (Peer A) can overwrite their own targeted nested file
      const peerASeed = await uploadNested(baseUrl, 'collab/doc.txt', 'v1', {
        headers: peerHeaders('dev_peer_a'),
        recipients: ['dev_peer_a'],
      });
      assert.equal(peerASeed.status, 200);

      const peerAUpdate = await uploadNested(
        baseUrl,
        'collab/doc.txt',
        'v2_upload',
        {
          headers: peerHeaders('dev_peer_a'),
          recipients: ['dev_peer_a'],
        },
      );
      assert.equal(peerAUpdate.status, 200);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'collab', 'doc.txt'), 'utf8'),
        'v2_upload',
      );

      const peerAParallelUpdate = await uploadParallelChunk(baseUrl, {
        fileId: 'peer_a_update_1',
        relativePath: 'collab/doc.txt',
        payload: 'v3_parallel',
        recipients: ['dev_peer_a'],
        headers: peerHeaders('dev_peer_a'),
      });
      assert.equal(peerAParallelUpdate.status, 200);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'collab', 'doc.txt'), 'utf8'),
        'v3_parallel',
      );

      // Host can overwrite any nested targeted file
      const hostUpdate = await uploadParallelChunk(baseUrl, {
        fileId: 'host_update_1',
        relativePath: 'collab/doc.txt',
        payload: 'v4_host',
      });
      assert.equal(hostUpdate.status, 200);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'collab', 'doc.txt'), 'utf8'),
        'v4_host',
      );

      // Untargeted nested folder sync still allows normal overwrites by any peer
      const sharedSeed = await uploadNested(
        baseUrl,
        'shared/notes.txt',
        'shared_v1',
        {
          headers: peerHeaders('dev_peer_a'),
        },
      );
      assert.equal(sharedSeed.status, 200);

      const sharedOverwrite = await uploadNested(
        baseUrl,
        'shared/notes.txt',
        'shared_v2',
        {
          headers: peerHeaders('dev_peer_b'),
        },
      );
      assert.equal(sharedOverwrite.status, 200);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'shared', 'notes.txt'), 'utf8'),
        'shared_v2',
      );

      // Root-level colliding upload by Peer B renames instead of overwriting Peer A's targeted root file under default auto_suffix
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const rootSeed = await uploadNested(
        baseUrl,
        'root_secret.txt',
        'root_original',
        {
          headers: peerHeaders('dev_peer_a'),
          recipients: ['dev_peer_a'],
        },
      );
      assert.equal(rootSeed.status, 200);

      const rootCollide = await uploadNested(
        baseUrl,
        'root_secret.txt',
        'peer_b_copy',
        {
          headers: peerHeaders('dev_peer_b'),
        },
      );
      assert.equal(rootCollide.status, 200);
      const rootCollideData = await rootCollide.json();
      assert.notEqual(rootCollideData.files[0].name, 'root_secret.txt');
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'root_secret.txt'), 'utf8'),
        'root_original',
      );
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
