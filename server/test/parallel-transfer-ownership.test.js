const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-parallel-ownership-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { issueSession, issueDeviceToken } = require('../middleware/auth');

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
    '----AirBridgeTestBoundary' + Math.random().toString(16).slice(2);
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
  host = '127.0.0.1',
  port,
  localAddress,
  headers = {},
  fileId,
  chunkIndex = 0,
  totalChunks = 2,
  chunkSize = 4,
  filename = 'note.txt',
  relativePath = 'note.txt',
  fileSize = 8,
  recipients = null,
  payload = 'AAAA',
}) {
  const fields = {
    fileId,
    chunkIndex: String(chunkIndex),
    totalChunks: String(totalChunks),
    chunkSize: String(chunkSize),
    filename,
    relativePath,
    fileSize: String(fileSize),
  };
  if (recipients) {
    fields.recipients = JSON.stringify(recipients);
  }
  const { boundary, body } = buildMultipartBody(fields, payload, filename);
  return sendHttpRequest({
    host,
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

describe('Parallel Chunk Transfer Ownership', () => {
  it('blocks a different peer (different IP and deviceId) from injecting chunks or recipients and lets owner complete', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      // Peer A starts a 2-chunk transfer from 127.0.0.1
      const peerAChunk0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_peer_a'),
        fileId: 'transfer_marker_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        payload: 'AAAA',
      });
      assert.equal(peerAChunk0.status, 200);
      assert.equal(peerAChunk0.json.completed, false);

      // Peer B (different IP 127.0.0.2 and different deviceId) attempts to finalize and lock out Peer A
      const peerBInject = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_peer_b'),
        fileId: 'transfer_marker_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        recipients: ['dev_peer_b'],
        payload: 'BBBB',
      });
      assert.equal(peerBInject.status, 403);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'note.txt')), false);

      // Peer A retries chunk 0 and completes chunk 1 cleanly
      const peerARetry0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_peer_a'),
        fileId: 'transfer_marker_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        payload: 'AAAA',
      });
      assert.equal(peerARetry0.status, 200);
      assert.equal(peerARetry0.json.completed, false);

      const peerAChunk1 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_peer_a'),
        fileId: 'transfer_marker_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        payload: 'CCCC',
      });
      assert.equal(peerAChunk1.status, 200);
      assert.equal(peerAChunk1.json.completed, true);

      // Verify file content belongs to Peer A and Peer A is not locked out
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'note.txt'), 'utf8'),
        'AAAACCCC',
      );
      const peerARead = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        path: '/api/files/note.txt',
        headers: peerHeaders('dev_peer_a'),
      });
      assert.equal(peerARead.status, 200);
      assert.equal(peerARead.text, 'AAAACCCC');

      // Completed transfer lookup: Peer B must receive 403, while Peer A retry gets 200
      const peerBCompletedLookup = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_peer_b'),
        fileId: 'transfer_marker_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        payload: 'CCCC',
      });
      assert.equal(peerBCompletedLookup.status, 403);

      const peerACompletedRetry = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_peer_a'),
        fileId: 'transfer_marker_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'note.txt',
        relativePath: 'note.txt',
        fileSize: 8,
        payload: 'CCCC',
      });
      assert.equal(peerACompletedRetry.status, 200);
      assert.equal(peerACompletedRetry.json.completed, true);
      assert.equal(
        peerACompletedRetry.json.file.name,
        peerAChunk1.json.file.name,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects same-IP different deviceId and different-IP spoofed deviceId', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const start = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_owner_1'),
        fileId: 'transfer_owner_check',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owner.txt',
        relativePath: 'owner.txt',
        fileSize: 8,
        payload: '1111',
      });
      assert.equal(start.status, 200);

      // Same IP, different deviceId -> 403
      const sameIpOtherDev = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_other_2'),
        fileId: 'transfer_owner_check',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owner.txt',
        relativePath: 'owner.txt',
        fileSize: 8,
        payload: '2222',
      });
      assert.equal(sameIpOtherDev.status, 403);

      // Same IP, missing deviceId -> 403
      const sameIpNoDev = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders(null),
        fileId: 'transfer_owner_check',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owner.txt',
        relativePath: 'owner.txt',
        fileSize: 8,
        payload: '2222',
      });
      assert.equal(sameIpNoDev.status, 403);

      // Different IP, spoofing owner's deviceId -> 403
      const otherIpSpoofedDev = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders('dev_owner_1'),
        fileId: 'transfer_owner_check',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owner.txt',
        relativePath: 'owner.txt',
        fileSize: 8,
        payload: '2222',
      });
      assert.equal(otherIpSpoofedDev.status, 403);

      // Owner completes
      const finish = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_owner_1'),
        fileId: 'transfer_owner_check',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'owner.txt',
        relativePath: 'owner.txt',
        fileSize: 8,
        payload: '3333',
      });
      assert.equal(finish.status, 200);
      assert.equal(finish.json.completed, true);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'owner.txt'), 'utf8'),
        '11113333',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces Office Mode verified session ownership on active and completed transfers', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const prevOffice = { ...stateStore.state.officeSecurity };
    stateStore.state.officeSecurity = {
      ...stateStore.state.officeSecurity,
      enabled: true,
      pin: '4242',
      requireApproval: false,
    };

    try {
      const sessionA = issueSession('127.0.0.1', 'dev_office_shared');
      const sessionB = issueSession('127.0.0.1', 'dev_office_shared');

      const start = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_office_shared', {
          Cookie: `airbridge_session=${sessionA}`,
        }),
        fileId: 'office_session_transfer',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'office.txt',
        relativePath: 'office.txt',
        fileSize: 8,
        payload: 'OFF1',
      });
      assert.equal(start.status, 200);

      // Different verified session on same IP and deviceId -> 403
      const wrongSession = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_office_shared', {
          Cookie: `airbridge_session=${sessionB}`,
        }),
        fileId: 'office_session_transfer',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'office.txt',
        relativePath: 'office.txt',
        fileSize: 8,
        payload: 'EVIL',
      });
      assert.equal(wrongSession.status, 403);

      // PIN-only (no session) on same IP and deviceId -> 403
      const pinOnly = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_office_shared', {
          'X-AirBridge-Pin': '4242',
        }),
        fileId: 'office_session_transfer',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'office.txt',
        relativePath: 'office.txt',
        fileSize: 8,
        payload: 'EVIL',
      });
      assert.equal(pinOnly.status, 403);

      // Original session completes
      const complete = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_office_shared', {
          Cookie: `airbridge_session=${sessionA}`,
        }),
        fileId: 'office_session_transfer',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'office.txt',
        relativePath: 'office.txt',
        fileSize: 8,
        payload: 'OFF2',
      });
      assert.equal(complete.status, 200);
      assert.equal(complete.json.completed, true);

      // Completed lookup with wrong session -> 403
      const wrongSessionCompleted = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_office_shared', {
          Cookie: `airbridge_session=${sessionB}`,
        }),
        fileId: 'office_session_transfer',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'office.txt',
        relativePath: 'office.txt',
        fileSize: 8,
        payload: 'OFF2',
      });
      assert.equal(wrongSessionCompleted.status, 403);
    } finally {
      stateStore.state.officeSecurity = prevOffice;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports legacy clients without deviceId while blocking other IPs and simulated peers hijacking host transfers', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      // Legacy peer without X-AirBridge-Device-Id
      const legacy0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders(null),
        fileId: 'legacy_no_devid',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'legacy.txt',
        relativePath: 'legacy.txt',
        fileSize: 8,
        payload: 'LEG1',
      });
      assert.equal(legacy0.status, 200);

      // Another IP without deviceId -> 403
      const otherIpNoDev = await postParallelChunk({
        port,
        localAddress: '127.0.0.2',
        headers: peerHeaders(null),
        fileId: 'legacy_no_devid',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'legacy.txt',
        relativePath: 'legacy.txt',
        fileSize: 8,
        payload: 'EVIL',
      });
      assert.equal(otherIpNoDev.status, 403);

      // Same IP with a deviceId -> 403
      const sameIpWithDev = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_intruder'),
        fileId: 'legacy_no_devid',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'legacy.txt',
        relativePath: 'legacy.txt',
        fileSize: 8,
        payload: 'EVIL',
      });
      assert.equal(sameIpWithDev.status, 403);

      // Same IP without deviceId completes
      const legacy1 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders(null),
        fileId: 'legacy_no_devid',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'legacy.txt',
        relativePath: 'legacy.txt',
        fileSize: 8,
        payload: 'LEG2',
      });
      assert.equal(legacy1.status, 200);
      assert.equal(legacy1.json.completed, true);

      // Host transfer cannot be hijacked by simulated peer on 127.0.0.1
      const host0 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: {},
        fileId: 'host_transfer_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'host.txt',
        relativePath: 'host.txt',
        fileSize: 8,
        payload: 'HST1',
      });
      assert.equal(host0.status, 200);

      const simPeerHijack = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders(null),
        fileId: 'host_transfer_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'host.txt',
        relativePath: 'host.txt',
        fileSize: 8,
        payload: 'EVIL',
      });
      assert.equal(simPeerHijack.status, 403);

      const host1 = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: {},
        fileId: 'host_transfer_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'host.txt',
        relativePath: 'host.txt',
        fileSize: 8,
        payload: 'HST2',
      });
      assert.equal(host1.status, 200);
      assert.equal(host1.json.completed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('allows host-originated dual-stack loopback (127.0.0.1 -> ::1) to complete', async () => {
    const server = createLoopbackAwareServer(app);
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '::', resolve);
      });
    } catch {
      // Skip if IPv6 is unavailable in the test environment
      return;
    }
    const { port } = server.address();

    try {
      const chunk0 = await postParallelChunk({
        host: '127.0.0.1',
        port,
        headers: { 'X-AirBridge-Device-Id': 'dev_host_dual' },
        fileId: 'dual_stack_host_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'dual.txt',
        relativePath: 'dual.txt',
        fileSize: 8,
        payload: 'DUA1',
      });
      assert.equal(chunk0.status, 200);

      const chunk1 = await postParallelChunk({
        host: '::1',
        port,
        headers: { 'X-AirBridge-Device-Id': 'dev_host_dual' },
        fileId: 'dual_stack_host_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'dual.txt',
        relativePath: 'dual.txt',
        fileSize: 8,
        payload: 'DUA2',
      });
      assert.equal(chunk1.status, 200);
      assert.equal(chunk1.json.completed, true);
      assert.equal(
        fs.readFileSync(path.join(UPLOADS_DIR, 'dual.txt'), 'utf8'),
        'DUA1DUA2',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
