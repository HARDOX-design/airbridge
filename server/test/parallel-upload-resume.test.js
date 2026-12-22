const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-parallel-resume-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { createFilesRouter } = require('../routes/files');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function buildMultipartBody(fields, chunk, filename) {
  const boundary =
    '----AirBridgeResumeTest' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`,
      ),
    );
  }
  const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="chunk"; filename="${filename}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    ),
  );
  parts.push(chunkBuf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

let loopbackAliasSupported = null;
function supportsLoopbackAliases() {
  if (loopbackAliasSupported !== null)
    return Promise.resolve(loopbackAliasSupported);
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => {
      loopbackAliasSupported = false;
      resolve(false);
    });
    probe.listen(0, '127.0.0.2', () => {
      loopbackAliasSupported = true;
      probe.close(() => resolve(true));
    });
  });
}

function createLoopbackAwareServer(handler) {
  return http.createServer((req, res) => {
    const aliasIp = req.headers['x-test-local-ip'];
    if (typeof aliasIp === 'string' && aliasIp) {
      delete req.headers['x-test-local-ip'];
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: aliasIp,
        configurable: true,
      });
    }
    handler(req, res);
  });
}

function sendHttpRequest({
  host = '127.0.0.1',
  port,
  method = 'GET',
  path: reqPath,
  localAddress,
  headers = {},
  body = null,
}) {
  return supportsLoopbackAliases().then(
    (canBindAlias) =>
      new Promise((resolve, reject) => {
        const reqHeaders = { ...headers };
        const useNativeLocal =
          !localAddress || localAddress === '127.0.0.1' || canBindAlias;
        if (!useNativeLocal) {
          reqHeaders['x-test-local-ip'] = localAddress;
        }
        const req = http.request(
          {
            host,
            port,
            method,
            path: reqPath,
            localAddress: useNativeLocal ? localAddress : undefined,
            agent: useNativeLocal ? undefined : false,
            headers: reqHeaders,
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let json = null;
              try {
                json = JSON.parse(text);
              } catch {}
              resolve({
                status: res.statusCode,
                headers: res.headers,
                text,
                json,
              });
            });
          },
        );
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      }),
  );
}

function postParallelChunk({
  port,
  localAddress,
  headers = {},
  fileId,
  chunkIndex = 0,
  totalChunks = 4,
  chunkSize = 4,
  filename = 'resumable.bin',
  relativePath = 'resumable.bin',
  fileSize = 16,
  payload = 'AAAA',
}) {
  const { boundary, body } = buildMultipartBody(
    {
      fileId,
      chunkIndex: String(chunkIndex),
      totalChunks: String(totalChunks),
      chunkSize: String(chunkSize),
      filename,
      relativePath,
      fileSize: String(fileSize),
    },
    payload,
    filename,
  );

  return sendHttpRequest({
    port,
    method: 'POST',
    path: '/api/upload-parallel',
    localAddress,
    headers: {
      ...headers,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.length),
    },
    body,
  });
}

function peerHeaders(deviceId, extra = {}) {
  const headers = {
    'X-AirBridge-Simulated-Peer': '1',
    ...extra,
  };
  if (deviceId) {
    headers['X-AirBridge-Device-Id'] = deviceId;
    headers['X-AirBridge-Device-Token'] = issueDeviceToken(deviceId);
  }
  return headers;
}

describe('Resumable Parallel Chunk Upload Status & Pause Endpoints', () => {
  it('returns sorted receivedChunks, enforces ownership (403), pauses, resumes, and completes with exact bytes', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const fileId = 'chunk_resume_flow_01';

      // 1. Unknown transfer returns exists: false
      const initialStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(initialStatus.status, 200);
      assert.equal(initialStatus.json.exists, false);
      assert.equal(initialStatus.json.completed, false);
      assert.deepEqual(initialStatus.json.receivedChunks, []);

      // 2. Invalid fileId rejected with 400
      const invalidStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: '/api/upload-parallel/ab/status',
      });
      assert.equal(invalidStatus.status, 400);

      // 3. Upload chunks 2 and 0 out of order (4 chunks total, 16 bytes)
      const c2 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        fileId,
        chunkIndex: 2,
        totalChunks: 4,
        chunkSize: 4,
        filename: 'movie.bin',
        relativePath: 'movie.bin',
        fileSize: 16,
        payload: 'CCCC',
      });
      assert.equal(c2.status, 200);

      const c0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        fileId,
        chunkIndex: 0,
        totalChunks: 4,
        chunkSize: 4,
        filename: 'movie.bin',
        relativePath: 'movie.bin',
        fileSize: 16,
        payload: 'AAAA',
      });
      assert.equal(c0.status, 200);

      // 4. Owner status check returns sorted receivedChunks [0, 2]
      const activeStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(activeStatus.status, 200);
      assert.equal(activeStatus.json.exists, true);
      assert.equal(activeStatus.json.completed, false);
      assert.deepEqual(activeStatus.json.receivedChunks, [0, 2]);
      assert.equal(activeStatus.json.totalChunks, 4);
      assert.equal(activeStatus.json.chunkSize, 4);
      assert.equal(activeStatus.json.fileSize, 16);
      assert.equal(activeStatus.json.paused, false);

      // 5. Different client/device receives 403 on both status and pause
      const otherStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_other_client'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(otherStatus.status, 403);

      const otherPause = await sendHttpRequest({
        port,
        method: 'POST',
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_other_client'),
        path: `/api/upload-parallel/${fileId}/pause`,
      });
      assert.equal(otherPause.status, 403);

      // 6. Owner pauses transfer; .part file remains intact and status reflects paused: true
      const pauseRes = await sendHttpRequest({
        port,
        method: 'POST',
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/pause`,
      });
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.json.success, true);
      assert.equal(pauseRes.json.paused, true);
      assert.equal(pauseRes.json.ttlMs, 30 * 60 * 1000);
      assert.deepEqual(pauseRes.json.receivedChunks, [0, 2]);

      const partPath = path.join(UPLOADS_DIR, `.movie.bin.${fileId}.part`);
      assert.equal(
        fs.existsSync(partPath),
        true,
        'Paused transfer must keep .part file intact',
      );

      const pausedStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(pausedStatus.status, 200);
      assert.equal(pausedStatus.json.paused, true);
      assert.deepEqual(pausedStatus.json.receivedChunks, [0, 2]);

      // 7. Resume by uploading missing chunks 1 and 3
      const c1 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        fileId,
        chunkIndex: 1,
        totalChunks: 4,
        chunkSize: 4,
        filename: 'movie.bin',
        relativePath: 'movie.bin',
        fileSize: 16,
        payload: 'BBBB',
      });
      assert.equal(c1.status, 200);
      assert.equal(c1.json.completed, false);

      const resumedStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(resumedStatus.status, 200);
      assert.equal(resumedStatus.json.paused, false);
      assert.deepEqual(resumedStatus.json.receivedChunks, [0, 1, 2]);

      const c3 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        fileId,
        chunkIndex: 3,
        totalChunks: 4,
        chunkSize: 4,
        filename: 'movie.bin',
        relativePath: 'movie.bin',
        fileSize: 16,
        payload: 'DDDD',
      });
      assert.equal(c3.status, 200);
      assert.equal(c3.json.completed, true);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'movie.bin'), 'utf8'),
        'AAAABBBBCCCCDDDD',
      );

      // 8. Completed status check returns completed: true for owner and 403 for other client
      const completedStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_resume_owner'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(completedStatus.status, 200);
      assert.equal(completedStatus.json.exists, true);
      assert.equal(completedStatus.json.completed, true);
      assert.deepEqual(completedStatus.json.receivedChunks, [0, 1, 2, 3]);

      const otherCompletedStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_other_client'),
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(otherCompletedStatus.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('extends idle cleanup TTL for paused transfers while still reaping unpaused idle transfers', async () => {
    const customRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-paused-ttl-'),
    );
    const customUploads = path.join(customRoot, 'uploads');
    const customChunks = path.join(customRoot, 'chunks');
    fs.mkdirSync(customUploads, { recursive: true });
    fs.mkdirSync(customChunks, { recursive: true });

    const customApp = express();
    customApp.use(express.json());
    const upload = multer({ dest: customChunks });
    const chunkUpload = multer({ dest: customChunks });
    const router = createFilesRouter({
      UPLOADS_DIR: customUploads,
      CHUNKS_TEMP_DIR: customChunks,
      upload,
      chunkUpload,
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: {
        getState: () => ({ roomSettings: { allowUploads: true } }),
        save: () => {},
      },
      parallelTransferIdleTimeoutMs: 120,
      parallelTransferPausedTimeoutMs: 2500,
      parallelTransferCleanupIntervalMs: 40,
    });
    customApp.use('/api', router);

    const server = createLoopbackAwareServer(customApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const unpausedId = 'chunk_unpaused_ttl_01';
      const pausedId = 'chunk_paused_ttl_02';

      await postParallelChunk({
        port,
        headers: peerHeaders('dev_ttl_owner'),
        fileId: unpausedId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'unpaused.bin',
        relativePath: 'unpaused.bin',
        fileSize: 8,
        payload: '1111',
      });

      await postParallelChunk({
        port,
        headers: peerHeaders('dev_ttl_owner'),
        fileId: pausedId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'paused.bin',
        relativePath: 'paused.bin',
        fileSize: 8,
        payload: '2222',
      });

      const pauseRes = await sendHttpRequest({
        port,
        method: 'POST',
        headers: peerHeaders('dev_ttl_owner'),
        path: `/api/upload-parallel/${pausedId}/pause`,
      });
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.json.paused, true);

      // Wait longer than unpaused idle timeout (120ms) + cleanup interval (40ms)
      await new Promise((r) => setTimeout(r, 280));

      const unpausedPart = path.join(
        customUploads,
        `.unpaused.bin.${unpausedId}.part`,
      );
      const pausedPart = path.join(
        customUploads,
        `.paused.bin.${pausedId}.part`,
      );

      assert.equal(
        fs.existsSync(unpausedPart),
        false,
        'Unpaused transfer .part should be reaped after idle timeout',
      );
      assert.equal(
        fs.existsSync(pausedPart),
        true,
        'Paused transfer .part should remain intact within paused TTL',
      );

      // Cancelling the paused transfer deletes its .part file immediately
      const abortBody = JSON.stringify({ fileId: pausedId });
      const abortRes = await sendHttpRequest({
        port,
        method: 'POST',
        headers: {
          ...peerHeaders('dev_ttl_owner'),
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(abortBody)),
        },
        path: '/api/upload-parallel/abort',
        body: abortBody,
      });
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.aborted, true);
      assert.equal(
        fs.existsSync(pausedPart),
        false,
        'Aborting a paused transfer must delete .part immediately',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(customRoot, { recursive: true, force: true });
    }
  });
});
