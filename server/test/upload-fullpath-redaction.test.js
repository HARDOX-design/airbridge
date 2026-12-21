const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-fullpath-redaction-'),
);
const FAKE_HOME = path.join(TEST_ROOT_DIR, 'secret-user-home');
const UPLOADS_DIR = path.join(FAKE_HOME, 'Downloads', 'AirBridge');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { server, stateStore, broadcastFilesUploaded } = require('../index');

after(async () => {
  if (ORIGINAL_HOME === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = ORIGINAL_HOME;
  }
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function peerHeaders(deviceId = 'dev_peer_redaction') {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Id': deviceId,
  };
}

function connectPeerSocket(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?simulatePeer=1&id=dev_peer_ws_listener`,
    );
    const onInit = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'init') {
          ws.off('message', onInit);
          resolve({ ws, initMsg: msg });
        }
      } catch {}
    };
    ws.on('message', onInit);
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`Unexpected WebSocket HTTP ${res.statusCode}`));
    });
    ws.once('error', reject);
  });
}

function waitForUploadBroadcast(ws, expectedOriginalName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(
        new Error(
          `Timed out waiting for files_uploaded broadcast containing ${expectedOriginalName}`,
        ),
      );
    }, timeoutMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (
          msg.type === 'files_uploaded' &&
          Array.isArray(msg.files) &&
          msg.files.some(
            (f) =>
              f.originalName === expectedOriginalName ||
              f.name === expectedOriginalName,
          )
        ) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(msg);
        }
      } catch {}
    };
    ws.on('message', onMessage);
  });
}

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function assertNoHostPathLeak(payload, label) {
  const serialized = JSON.stringify(payload);
  assert.equal(
    serialized.includes(FAKE_HOME),
    false,
    `${label} leaked FAKE_HOME (${FAKE_HOME}): ${serialized}`,
  );
  assert.equal(
    serialized.includes(UPLOADS_DIR),
    false,
    `${label} leaked UPLOADS_DIR (${UPLOADS_DIR}): ${serialized}`,
  );
  assert.equal(
    serialized.includes('secret-user-home'),
    false,
    `${label} leaked home directory segment: ${serialized}`,
  );
}

describe('Upload responses and WebSocket broadcasts omit host fullPath', () => {
  it('omits fullPath and host directories from /api/upload, /api/upload-parallel, /api/upload-snap, and files_uploaded broadcasts', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let peerWs = null;
    try {
      // 0. Verify /api/info redacts HOME to ~
      const infoRes = await fetch(`${baseUrl}/api/info`, {
        headers: peerHeaders(),
      });
      assert.equal(infoRes.status, 200);
      const infoData = await infoRes.json();
      assert.equal(infoData.downloadsDir, '~/Downloads/AirBridge');
      assertNoHostPathLeak(infoData, 'GET /api/info');

      // Connect non-host WebSocket client
      const connected = await connectPeerSocket(port);
      peerWs = connected.ws;

      // 1. POST /api/upload (single file + nested folder file)
      const uploadBroadcastPromise = waitForUploadBroadcast(
        peerWs,
        'nested.txt',
      );
      const uploadForm = new FormData();
      uploadForm.append(
        'paths',
        JSON.stringify(['single.txt', 'docs/nested.txt']),
      );
      uploadForm.append('files', new Blob(['hello-single']), 'single.txt');
      uploadForm.append('files', new Blob(['hello-nested']), 'nested.txt');

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders(),
        body: uploadForm,
      });
      assert.equal(uploadRes.status, 200);
      const uploadJson = await uploadRes.json();
      assert.equal(uploadJson.success, true);
      assert.equal(uploadJson.files.length, 2);
      assertNoHostPathLeak(uploadJson, 'POST /api/upload response');

      const singleFile = uploadJson.files.find(
        (f) => f.originalName === 'single.txt',
      );
      const nestedFile = uploadJson.files.find(
        (f) => f.originalName === 'nested.txt',
      );
      assert.ok(singleFile && nestedFile);
      assert.equal('fullPath' in singleFile, false);
      assert.equal('fullPath' in nestedFile, false);
      assert.equal(singleFile.relativePath, 'single.txt');
      assert.equal(singleFile.folder, null);
      assert.equal(singleFile.path, '/api/files/single.txt');
      assert.equal(singleFile.targeted, false);
      assert.equal(nestedFile.relativePath, 'docs/nested.txt');
      assert.equal(nestedFile.folder, 'docs');
      assert.equal(nestedFile.path, '/api/files/docs/nested.txt');
      assert.equal(nestedFile.targeted, false);

      // Verify uploaded files remain downloadable via vault-relative path
      const dlNested = await fetch(`${baseUrl}${nestedFile.path}`, {
        headers: peerHeaders(),
      });
      assert.equal(dlNested.status, 200);
      assert.equal(await dlNested.text(), 'hello-nested');

      const uploadWsMsg = await uploadBroadcastPromise;
      assertNoHostPathLeak(uploadWsMsg, 'WS files_uploaded (/api/upload)');
      for (const f of uploadWsMsg.files) {
        assert.equal('fullPath' in f, false);
      }

      // 2. POST /api/upload-parallel
      const parallelBroadcastPromise = waitForUploadBroadcast(
        peerWs,
        'parallel.txt',
      );
      const parallelContent = 'hello-parallel-chunk';
      const parallelForm = new FormData();
      parallelForm.append('fileId', 'parallel_redaction_test_1');
      parallelForm.append('filename', 'parallel.txt');
      parallelForm.append('relativePath', 'bundle/parallel.txt');
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append(
        'chunkSize',
        String(Buffer.byteLength(parallelContent)),
      );
      parallelForm.append(
        'fileSize',
        String(Buffer.byteLength(parallelContent)),
      );
      parallelForm.append('chunk', new Blob([parallelContent]), 'chunk.bin');

      const parallelRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: peerHeaders(),
        body: parallelForm,
      });
      assert.equal(parallelRes.status, 200);
      const parallelJson = await parallelRes.json();
      assert.equal(parallelJson.success, true);
      assert.equal(parallelJson.completed, true);
      assert.equal('fullPath' in parallelJson.file, false);
      assert.equal(parallelJson.file.relativePath, 'bundle/parallel.txt');
      assert.equal(parallelJson.file.folder, 'bundle');
      assert.equal(parallelJson.file.path, '/api/files/bundle/parallel.txt');
      assert.equal(parallelJson.file.targeted, false);
      assertNoHostPathLeak(parallelJson, 'POST /api/upload-parallel response');

      const parallelWsMsg = await parallelBroadcastPromise;
      assertNoHostPathLeak(
        parallelWsMsg,
        'WS files_uploaded (/api/upload-parallel)',
      );
      for (const f of parallelWsMsg.files) {
        assert.equal('fullPath' in f, false);
      }

      // 3. POST /api/upload-snap
      const snapBroadcastPromise = waitForUploadBroadcast(peerWs, 'snap.jpg');
      const snapForm = new FormData();
      snapForm.append(
        'file',
        new Blob(['fake-jpeg-bytes'], { type: 'image/jpeg' }),
        'snap.jpg',
      );
      snapForm.append('note', 'test snap');

      const snapRes = await fetch(`${baseUrl}/api/upload-snap`, {
        method: 'POST',
        headers: peerHeaders(),
        body: snapForm,
      });
      assert.equal(snapRes.status, 200);
      const snapJson = await snapRes.json();
      assert.equal(snapJson.success, true);
      assert.equal('fullPath' in snapJson.file, false);
      assert.equal(snapJson.file.isSnap, true);
      assert.equal(snapJson.file.note, 'test snap');
      assert.equal(snapJson.file.targeted, false);
      assert.ok(snapJson.file.relativePath);
      assert.ok(snapJson.file.path.startsWith('/api/files/'));
      assertNoHostPathLeak(snapJson, 'POST /api/upload-snap response');

      const snapWsMsg = await snapBroadcastPromise;
      assertNoHostPathLeak(snapWsMsg, 'WS files_uploaded (/api/upload-snap)');
      for (const f of snapWsMsg.files) {
        assert.equal('fullPath' in f, false);
      }

      // 4. Direct defense-in-depth check on broadcastFilesUploaded
      const directBroadcastPromise = waitForUploadBroadcast(
        peerWs,
        'synthetic.txt',
      );
      broadcastFilesUploaded(
        [
          {
            name: 'synthetic.txt',
            originalName: 'synthetic.txt',
            relativePath: 'synthetic.txt',
            path: '/api/files/synthetic.txt',
            size: 4,
            fullPath: path.join(UPLOADS_DIR, 'synthetic.txt'),
          },
        ],
        'DirectCaller',
      );
      const directWsMsg = await directBroadcastPromise;
      assertNoHostPathLeak(
        directWsMsg,
        'WS files_uploaded (direct broadcastFilesUploaded)',
      );
      assert.equal(directWsMsg.files.length, 1);
      assert.equal('fullPath' in directWsMsg.files[0], false);
      assert.equal(directWsMsg.files[0].relativePath, 'synthetic.txt');
    } finally {
      await closeSocket(peerWs);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
