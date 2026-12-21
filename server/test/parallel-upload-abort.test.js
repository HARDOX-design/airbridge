const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-parallel-abort-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { CHUNKS_TEMP_DIR } = require('../lib/chunkReaper');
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
    '----AirBridgeAbortTest' + Math.random().toString(16).slice(2);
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
  totalChunks = 2,
  chunkSize = 4,
  filename = 'video.bin',
  relativePath = 'video.bin',
  fileSize = 8,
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

function postAbort({ port, localAddress, headers = {}, fileId }) {
  const body = JSON.stringify({ fileId });
  return sendHttpRequest({
    port,
    method: 'POST',
    path: '/api/upload-parallel/abort',
    localAddress,
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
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

describe('Parallel Chunk Upload Abort Endpoint', () => {
  it('deletes active .part and temp chunk files immediately and rejects late chunks with 410', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const fileId = 'chunk_abort_immediate_01';
      const chunk0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_abort_owner'),
        fileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'cancel-me.bin',
        relativePath: 'cancel-me.bin',
        fileSize: 8,
        payload: 'AAAA',
      });
      assert.equal(chunk0.status, 200);
      assert.equal(chunk0.json.completed, false);

      const expectedPartPath = path.join(
        UPLOADS_DIR,
        `.cancel-me.bin.${fileId}.part`,
      );
      assert.equal(
        fs.existsSync(expectedPartPath),
        true,
        'Expected active .part file before abort',
      );

      // Also create a staged temp chunk inside CHUNKS_TEMP_DIR associated with this fileId
      fs.mkdirSync(CHUNKS_TEMP_DIR, { recursive: true });
      const stagedChunkPath = path.join(CHUNKS_TEMP_DIR, `${fileId}_0.tmp`);
      fs.writeFileSync(stagedChunkPath, 'staged-bytes');
      assert.equal(fs.existsSync(stagedChunkPath), true);

      const abortRes = await postAbort({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_abort_owner'),
        fileId,
      });
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.success, true);
      assert.equal(abortRes.json.aborted, true);
      assert.ok(abortRes.json.removedCount >= 2);
      assert.equal(
        fs.existsSync(expectedPartPath),
        false,
        'Expected .part file to be removed immediately',
      );
      assert.equal(
        fs.existsSync(stagedChunkPath),
        false,
        'Expected temp chunk in CHUNKS_TEMP_DIR to be removed',
      );

      // Late chunk for the aborted fileId must be rejected with 410 Gone
      const lateChunk = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_abort_owner'),
        fileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'cancel-me.bin',
        relativePath: 'cancel-me.bin',
        fileSize: 8,
        payload: 'BBBB',
      });
      assert.equal(lateChunk.status, 410);
      assert.equal(fs.existsSync(expectedPartPath), false);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'cancel-me.bin')),
        false,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('prevents another client from aborting an active transfer owned by someone else', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const fileId = 'chunk_abort_ownership_02';
      const chunk0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_owner_a'),
        fileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owned.bin',
        relativePath: 'owned.bin',
        fileSize: 8,
        payload: '1111',
      });
      assert.equal(chunk0.status, 200);

      const attackerAbort = await postAbort({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_attacker_b'),
        fileId,
      });
      assert.equal(attackerAbort.status, 403);

      // Owner can still complete the transfer
      const chunk1 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_owner_a'),
        fileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owned.bin',
        relativePath: 'owned.bin',
        fileSize: 8,
        payload: '2222',
      });
      assert.equal(chunk1.status, 200);
      assert.equal(chunk1.json.completed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects path traversal and malformed fileIds with 400 and never deletes files outside CHUNKS_TEMP_DIR', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const outsideFile = path.join(TEST_ROOT_DIR, 'do-not-delete.txt');
      fs.writeFileSync(outsideFile, 'precious');

      for (const badId of [
        '',
        'ab',
        '../do-not-delete.txt',
        '../../etc/passwd',
        'chunk/../../x',
        'bad id!',
      ]) {
        const res = await postAbort({
          port,
          localAddress: '127.0.0.1',
          headers: peerHeaders('dev_path_test'),
          fileId: badId,
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for invalid fileId "${badId}", got ${res.status}`,
        );
      }

      assert.equal(fs.existsSync(outsideFile), true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('returns 200 cleanly when aborting an already-reaped or nonexistent valid fileId', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const res = await sendHttpRequest({
        port,
        method: 'DELETE',
        path: '/api/upload-parallel/chunk_already_reaped_999',
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_reaped_test'),
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.success, true);
      assert.equal(res.json.aborted, true);
      assert.equal(res.json.removedCount, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('requires authentication when Office PIN security is enabled', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const state = stateStore.getState();
    const prevSecurity = { ...state.officeSecurity };
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '4321';

    try {
      const unauthRes = await postAbort({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_unauth_peer'),
        fileId: 'chunk_unauth_abort_01',
      });
      assert.equal(unauthRes.status, 401);
    } finally {
      Object.assign(state.officeSecurity, prevSecurity);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('does not delete another client fallback chunk_*.tmp file when aborting fileId "chunk"', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      // 1. Live out-of-order multipart upload from Client A while Client B aborts fileId="chunk"
      const boundary =
        '----AirBridgeOutOfOrder' + Math.random().toString(16).slice(2);
      const chunkPayload = Buffer.from('HELLO_FALLBACK_CHUNK');
      const chunkPart = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="chunk"; filename="out-of-order.bin"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`,
        ),
        chunkPayload,
        Buffer.from('\r\n'),
      ]);
      const fields = {
        fileId: 'victim_out_of_order_01',
        chunkIndex: '0',
        totalChunks: '1',
        chunkSize: String(chunkPayload.length),
        filename: 'out-of-order.bin',
        relativePath: 'out-of-order.bin',
        fileSize: String(chunkPayload.length),
      };
      const trailingParts = [];
      for (const [name, value] of Object.entries(fields)) {
        trailingParts.push(
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
              `${value}\r\n`,
          ),
        );
      }
      trailingParts.push(Buffer.from(`--${boundary}--\r\n`));
      const metadataPart = Buffer.concat(trailingParts);
      const totalLength = chunkPart.length + metadataPart.length;

      fs.mkdirSync(CHUNKS_TEMP_DIR, { recursive: true });

      const clientAResponsePromise = new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/api/upload-parallel',
            headers: {
              ...peerHeaders('dev_victim_a'),
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
              'Content-Length': String(totalLength),
            },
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
              resolve({ status: res.statusCode, text, json });
            });
          },
        );
        req.on('error', reject);
        req.write(chunkPart);

        // Wait until the fallback chunk_<ts>_<hex>.tmp file appears in CHUNKS_TEMP_DIR
        const waitForFallbackFile = async () => {
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const entries = fs.readdirSync(CHUNKS_TEMP_DIR);
            if (
              entries.some((name) => /^chunk_\d+_[a-f0-9]+\.tmp$/i.test(name))
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
        };

        waitForFallbackFile()
          .then(async () => {
            // Client B attempts to delete Client A's staged fallback chunk by aborting fileId="chunk"
            const abortRes = await postAbort({
              port,
              localAddress: '127.0.0.2',
              headers: peerHeaders('dev_attacker_b'),
              fileId: 'chunk',
            });
            assert.equal(abortRes.status, 200);
            assert.equal(abortRes.json.removedCount, 0);

            // Finish Client A's multipart stream
            req.end(metadataPart);
          })
          .catch(reject);
      });

      const clientARes = await clientAResponsePromise;
      assert.equal(
        clientARes.status,
        200,
        `Expected Client A upload to succeed, got ${clientARes.status}: ${clientARes.text}`,
      );
      assert.equal(clientARes.json.completed, true);

      // 2. Even if an attacker owns an active transfer with fileId="chunk" and aborts it,
      // another client's chunk_<ts>_<hex>.tmp fallback file must remain intact.
      const fallbackPath = path.join(
        CHUNKS_TEMP_DIR,
        `chunk_${Date.now()}_0123456789abcdef0123456789abcdef.tmp`,
      );
      fs.writeFileSync(fallbackPath, 'victim-fallback-data');
      try {
        const attackerStart = await postParallelChunk({
          port,
          localAddress: '127.0.0.2',
          headers: peerHeaders('dev_attacker_b'),
          fileId: 'chunk',
          chunkIndex: 0,
          totalChunks: 2,
          chunkSize: 4,
          filename: 'attacker.bin',
          relativePath: 'attacker.bin',
          fileSize: 8,
          payload: 'XXXX',
        });
        assert.equal(attackerStart.status, 200);

        const attackerAbort = await postAbort({
          port,
          localAddress: '127.0.0.2',
          headers: peerHeaders('dev_attacker_b'),
          fileId: 'chunk',
        });
        assert.equal(attackerAbort.status, 200);
        assert.equal(
          fs.existsSync(fallbackPath),
          true,
          'Expected fallback chunk_*.tmp file to remain intact',
        );
      } finally {
        try {
          fs.unlinkSync(fallbackPath);
        } catch {}
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('does not allow pre-aborting an unstarted fileId or cross-client tombstones to block another client with 410', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const preAbortFileId = 'victim_pretombstone_0001';
      // Client B pre-aborts an unstarted fileId
      const preAbortRes = await postAbort({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_attacker_pre'),
        fileId: preAbortFileId,
      });
      assert.equal(preAbortRes.status, 200);
      assert.equal(preAbortRes.json.success, true);
      assert.equal(preAbortRes.json.aborted, true);
      assert.equal(preAbortRes.json.removedCount, 0);

      // Client A uploads with that fileId and must succeed (not HTTP 410)
      const victimUpload = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_victim_pre'),
        fileId: preAbortFileId,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 4,
        filename: 'victim-pre.bin',
        relativePath: 'victim-pre.bin',
        fileSize: 4,
        payload: 'ABCD',
      });
      assert.equal(victimUpload.status, 200);
      assert.equal(victimUpload.json.completed, true);

      // Even if Client B starts and aborts an owned transfer with sharedFileId,
      // Client A can still upload with sharedFileId (tombstone is owner-scoped)
      const sharedFileId = 'shared_owner_scoped_0002';
      const bStart = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_attacker_pre'),
        fileId: sharedFileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'b-shared.bin',
        relativePath: 'b-shared.bin',
        fileSize: 8,
        payload: '1111',
      });
      assert.equal(bStart.status, 200);

      const bAbort = await postAbort({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_attacker_pre'),
        fileId: sharedFileId,
      });
      assert.equal(bAbort.status, 200);

      // Client B itself still receives 410 for late chunks
      const bLate = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_attacker_pre'),
        fileId: sharedFileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'b-shared.bin',
        relativePath: 'b-shared.bin',
        fileSize: 8,
        payload: '2222',
      });
      assert.equal(bLate.status, 410);

      // Client A is not blocked by Client B's tombstone
      const aUpload = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_victim_pre'),
        fileId: sharedFileId,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 4,
        filename: 'a-shared.bin',
        relativePath: 'a-shared.bin',
        fileSize: 4,
        payload: 'ZZZZ',
      });
      assert.equal(aUpload.status, 200);
      assert.equal(aUpload.json.completed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('returns 403 on abort endpoints for peers when roomSettings.allowUploads is false', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const state = stateStore.getState();
    const prevAllowUploads = state.roomSettings.allowUploads;
    state.roomSettings.allowUploads = false;

    try {
      const postRes = await postAbort({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_blocked_peer'),
        fileId: 'chunk_blocked_abort_01',
      });
      assert.equal(postRes.status, 403);

      const deleteRes = await sendHttpRequest({
        port,
        method: 'DELETE',
        path: '/api/upload-parallel/chunk_blocked_abort_01',
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_blocked_peer'),
      });
      assert.equal(deleteRes.status, 403);

      // Host remains permitted even when peer uploads are disabled
      const hostRes = await postAbort({
        port,
        localAddress: '127.0.0.1',
        headers: {},
        fileId: 'chunk_blocked_abort_01',
      });
      assert.equal(hostRes.status, 200);
    } finally {
      state.roomSettings.allowUploads = prevAllowUploads;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('bounds abortedTransfers map size by evicting oldest tombstones', async () => {
    const express = require('express');
    const { createFilesRouter } = require('../routes/files');

    const boundedRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-aborted-cap-'),
    );
    const boundedUploads = path.join(boundedRoot, 'uploads');
    const boundedChunks = path.join(boundedRoot, 'chunks');
    fs.mkdirSync(boundedUploads, { recursive: true });
    fs.mkdirSync(boundedChunks, { recursive: true });

    const boundedApp = express();
    boundedApp.use(express.json());
    boundedApp.use(
      '/api',
      createFilesRouter({
        UPLOADS_DIR: boundedUploads,
        CHUNKS_TEMP_DIR: boundedChunks,
        upload: {
          single: () => (_req, _res, next) => next(),
          array: () => (_req, _res, next) => next(),
        },
        broadcastFilesUploaded: () => {},
        broadcast: () => {},
        isMac: false,
        isWindows: false,
        stateStore: {
          getState: () => ({ roomSettings: { allowUploads: true } }),
          save: () => {},
        },
        maxAbortedTransfers: 2,
      }),
    );

    const server = createLoopbackAwareServer(boundedApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const headers = peerHeaders('dev_cap_owner');
      const ids = ['cap_abort_id_01', 'cap_abort_id_02', 'cap_abort_id_03'];

      for (const fileId of ids) {
        const start = await postParallelChunk({
          port,
          localAddress: '127.0.0.1',
          headers,
          fileId,
          chunkIndex: 0,
          totalChunks: 2,
          chunkSize: 4,
          filename: `${fileId}.bin`,
          relativePath: `${fileId}.bin`,
          fileSize: 8,
          payload: 'AAAA',
        });
        assert.equal(start.status, 200);

        const ab = await postAbort({
          port,
          localAddress: '127.0.0.1',
          headers,
          fileId,
        });
        assert.equal(ab.status, 200);
      }

      // Most recent 2 tombstones are still enforced (HTTP 410)
      for (const recentId of ['cap_abort_id_02', 'cap_abort_id_03']) {
        const late = await postParallelChunk({
          port,
          localAddress: '127.0.0.1',
          headers,
          fileId: recentId,
          chunkIndex: 1,
          totalChunks: 2,
          chunkSize: 4,
          filename: `${recentId}.bin`,
          relativePath: `${recentId}.bin`,
          fileSize: 8,
          payload: 'BBBB',
        });
        assert.equal(
          late.status,
          410,
          `Expected recent tombstone ${recentId} to return 410`,
        );
      }

      // Oldest tombstone (cap_abort_id_01) was evicted due to maxAbortedTransfers: 2
      const reused = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers,
        fileId: 'cap_abort_id_01',
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 4,
        filename: 'cap_abort_id_01_reused.bin',
        relativePath: 'cap_abort_id_01_reused.bin',
        fileSize: 4,
        payload: 'CCCC',
      });
      assert.equal(
        reused.status,
        200,
        'Expected evicted tombstone fileId to be accepted again',
      );
      assert.equal(reused.json.completed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      try {
        fs.rmSync(boundedRoot, { recursive: true, force: true });
      } catch {}
    }
  });
});
