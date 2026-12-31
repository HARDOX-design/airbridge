const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-direct-drop-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const auth = require('../middleware/auth');
const {
  createDirectPipeManager,
  DIRECT_PIPE_ERROR_CODES,
} = require('../lib/directPipe');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function connectSocket(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];

    const ws = new WebSocket(url, options);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const waiter = waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    });

    function waitForMessage(predicate, timeoutMs = 4000, label = 'message') {
      const existingIndex = messages.findIndex(predicate);
      if (existingIndex >= 0) {
        return Promise.resolve(messages[existingIndex]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WebSocket ${label}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    const openTimer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for WebSocket open'));
    }, 4000);

    ws.once('open', () => {
      clearTimeout(openTimer);
      resolve({ ws, messages, waitForMessage });
    });
    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

function httpRequest({
  port,
  method = 'GET',
  reqPath,
  headers = {},
  body = null,
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch {}
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            buffer,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

describe('DirectPipeManager unit lifecycle', () => {
  it('prunes expired inactive pipes and leaves active pipes intact', async () => {
    let fakeNow = 1_000_000;
    const mgr = createDirectPipeManager({
      pipeTtlMs: 5000,
      connectWaitMs: 5000,
      now: () => fakeNow,
    });

    const staleOffer = mgr.create({
      senderId: 'alice',
      senderName: 'Alice',
      targetId: 'bob',
      filename: 'old.bin',
      size: 10,
    });
    const activeOffer = mgr.create({
      senderId: 'alice',
      senderName: 'Alice',
      targetId: 'bob',
      filename: 'active.bin',
      size: 10,
    });

    // Start both upload and download on activeOffer so it is actively streaming
    const dl = mgr.beginDownload(activeOffer.pipeId, 'bob');
    const src = new PassThrough();
    const uploadPromise = mgr.streamUpload(activeOffer.pipeId, 'alice', src);

    fakeNow += 6000;
    const pruned = mgr.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(mgr.get(staleOffer.pipeId), null);
    assert.ok(mgr.get(activeOffer.pipeId));

    // Finish active stream cleanly
    dl.stream.resume();
    src.end(Buffer.from('0123456789'));
    const uploadedBytes = await uploadPromise;
    assert.equal(uploadedBytes, 10);
    dl.cleanup();
    assert.equal(mgr.size(), 0);
  });

  it('rejects upload with TIMEOUT when receiver does not connect in time', async () => {
    const mgr = createDirectPipeManager({
      pipeTtlMs: 5000,
      connectWaitMs: 60,
    });
    const offer = mgr.create({
      senderId: 'alice',
      senderName: 'Alice',
      targetId: 'bob',
      filename: 'timeout.bin',
      size: 5,
    });
    const src = new PassThrough();
    await assert.rejects(
      () => mgr.streamUpload(offer.pipeId, 'alice', src),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.TIMEOUT,
    );
    assert.equal(mgr.size(), 0);
  });

  it('rejects waitForDownload with TIMEOUT when receiver stalls past downloadFinishWaitMs', async () => {
    const mgr = createDirectPipeManager({
      pipeTtlMs: 5000,
      connectWaitMs: 5000,
      downloadFinishWaitMs: 60,
    });
    const offer = mgr.create({
      senderId: 'alice',
      senderName: 'Alice',
      targetId: 'bob',
      filename: 'stalled.bin',
      size: 16,
    });
    const pipe = mgr.get(offer.pipeId);
    const dl = mgr.beginDownload(offer.pipeId, 'bob');
    const src = new PassThrough();
    const uploadPromise = mgr.streamUpload(offer.pipeId, 'alice', src);
    // End upload into the 1 MiB PassThrough buffer without draining dl.stream
    src.end(Buffer.from('0123456789abcdef'));
    const bytes = await uploadPromise;
    assert.equal(bytes, 16);

    await assert.rejects(
      () => mgr.waitForDownload(pipe),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.TIMEOUT,
    );
    dl.cleanup();
  });

  it('rejects waitForDownload with ABORTED when receiver disconnects after upload finishes into buffer', async () => {
    const mgr = createDirectPipeManager({
      pipeTtlMs: 5000,
      connectWaitMs: 5000,
      downloadFinishWaitMs: 5000,
    });
    const offer = mgr.create({
      senderId: 'alice',
      senderName: 'Alice',
      targetId: 'bob',
      filename: 'buffered-drop.bin',
      size: 16,
    });
    const pipe = mgr.get(offer.pipeId);
    const dl = mgr.beginDownload(offer.pipeId, 'bob');
    const src = new PassThrough();
    const uploadPromise = mgr.streamUpload(offer.pipeId, 'alice', src);
    // Upload finishes completely into the 1 MiB PassThrough buffer before receiver drains
    src.end(Buffer.from('0123456789abcdef'));
    assert.equal(await uploadPromise, 16);

    const waitPromise = mgr.waitForDownload(pipe);
    dl.cleanup(new Error('Connection closed during transfer'));
    await assert.rejects(
      () => waitPromise,
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.ABORTED,
    );
  });
});

describe('Direct Drop signaling and Live Relay HTTP/WS integration', () => {
  it('supports direct_signal relay, peer_offline errors, capability flag, Live Relay streaming, auth, decline, and abort cleanup', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };

    const sockets = [];
    try {
      state.officeSecurity.enabled = false;

      // 1. /api/info advertises directDropSupported: true
      const infoRes = await httpRequest({ port, reqPath: '/api/info' });
      assert.equal(infoRes.statusCode, 200);
      assert.equal(infoRes.json?.directDropSupported, true);

      // Connect Alice and Bob as simulated peers so each receives a verified deviceToken
      const aliceConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Alice`,
        { headers: { 'x-airbridge-simulated-peer': '1' } },
      );
      sockets.push(aliceConn.ws);
      const aliceInit = await aliceConn.waitForMessage(
        (m) => m.type === 'init',
      );
      assert.equal(aliceInit.serverInfo?.directDropSupported, true);
      const aliceId = aliceInit.clientId;
      const aliceDeviceToken = aliceInit.deviceToken;
      assert.ok(aliceId && aliceDeviceToken);

      const bobConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Bob`,
        { headers: { 'x-airbridge-simulated-peer': '1' } },
      );
      sockets.push(bobConn.ws);
      const bobInit = await bobConn.waitForMessage((m) => m.type === 'init');
      const bobId = bobInit.clientId;
      const bobDeviceToken = bobInit.deviceToken;
      assert.ok(bobId && bobDeviceToken);

      const eveToken = auth.issueDeviceToken('dev_eve_unauthorized');

      // 2. direct_signal forwards from Alice to Bob with fromId and fromName
      aliceConn.ws.send(
        JSON.stringify({
          type: 'direct_signal',
          payload: {
            targetId: bobId,
            signal: {
              kind: 'invite',
              sessionId: 'dd_1',
              name: 'clip.mp4',
              size: 42,
            },
          },
        }),
      );
      const relayed = await bobConn.waitForMessage(
        (m) => m.type === 'direct_signal' && m.signal?.sessionId === 'dd_1',
      );
      assert.equal(relayed.fromId, aliceId);
      assert.equal(relayed.fromName, 'Alice');
      assert.equal(relayed.signal.kind, 'invite');
      assert.equal(relayed.signal.name, 'clip.mp4');

      // 3. direct_signal to offline device returns direct_signal_error (peer_offline)
      aliceConn.ws.send(
        JSON.stringify({
          type: 'direct_signal',
          payload: {
            targetId: 'ghost_offline_peer',
            signal: { kind: 'invite', sessionId: 'dd_offline' },
          },
        }),
      );
      const offlineErr = await aliceConn.waitForMessage(
        (m) =>
          m.type === 'direct_signal_error' &&
          m.targetId === 'ghost_offline_peer',
      );
      assert.equal(offlineErr.reason, 'peer_offline');

      // 4. Live Relay offer creation, unauthorized 403, concurrent streaming with JSON content-type, zero disk writes, progress + done events
      const jsonPayload = Buffer.from(
        JSON.stringify({
          message: 'AIRDROP-DIRECT-LIVE-RELAY',
          padding: 'x'.repeat(256 * 1024),
        }),
        'utf8',
      );
      const offerRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'nested\\dir\\report.json',
          relativePath: 'C:\\..\\project\\nested\\..\\dir\\report.json',
          fileId: 'f_report_1',
          size: jsonPayload.length,
          contentType: 'application/json',
          senderName: 'Alice',
          batchId: 'batch_1',
          batchIndex: 1,
          batchTotal: 2,
        }),
      });
      assert.equal(offerRes.statusCode, 201);
      assert.equal(offerRes.json?.success, true);
      const pipeId = offerRes.json?.offer?.pipeId;
      const downloadToken = offerRes.json?.downloadToken;
      assert.ok(pipeId && pipeId.startsWith('dp_'));
      assert.equal(offerRes.json.offer.filename, 'report.json');
      assert.equal(
        offerRes.json.offer.relativePath,
        'project/nested/dir/report.json',
      );
      assert.equal(offerRes.json.offer.fileId, 'f_report_1');
      assert.equal(offerRes.json.offer.batchId, 'batch_1');
      assert.equal(offerRes.json.offer.batchIndex, 1);
      assert.equal(offerRes.json.offer.batchTotal, 2);
      assert.ok(typeof downloadToken === 'string' && downloadToken.length > 10);

      const wsOffer = await bobConn.waitForMessage(
        (m) => m.type === 'direct_pipe_offer' && m.offer?.pipeId === pipeId,
      );
      assert.equal(wsOffer.downloadToken, downloadToken);
      assert.equal(
        wsOffer.offer.relativePath,
        'project/nested/dir/report.json',
      );
      assert.equal(wsOffer.offer.fileId, 'f_report_1');

      // Unauthorized third party gets 403 on download, upload, and decline
      const eveDlRes = await httpRequest({
        port,
        method: 'GET',
        reqPath: `/api/direct-pipe/${pipeId}/download`,
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': eveToken,
        },
      });
      assert.equal(eveDlRes.statusCode, 403);

      const eveUpRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/direct-pipe/${pipeId}/upload`,
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': eveToken,
        },
        body: Buffer.from('nope'),
      });
      assert.equal(eveUpRes.statusCode, 403);

      const eveDeclineRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/direct-pipe/${pipeId}/decline`,
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': eveToken,
        },
      });
      assert.equal(eveDeclineRes.statusCode, 403);

      // Tampered tok parameter is rejected with 403
      const badTokRes = await httpRequest({
        port,
        method: 'GET',
        reqPath: `/api/direct-pipe/${pipeId}/download?tok=tampered.token`,
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': eveToken,
        },
      });
      assert.equal(badTokRes.statusCode, 403);

      // Concurrent streaming upload (with application/json Content-Type!) and download via signed tok
      const uploadPromise = new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: `/api/direct-pipe/${pipeId}/upload`,
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-token': aliceDeviceToken,
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              });
            });
          },
        );
        req.on('error', reject);
        // Drip chunks across >260ms after download starts so direct_pipe_progress fires at least once
        const half = Math.floor(jsonPayload.length / 2);
        req.write(jsonPayload.subarray(0, half));
        setTimeout(() => {
          req.end(jsonPayload.subarray(half));
        }, 300);
      });

      const downloadPromise = (async () => {
        await new Promise((r) => setTimeout(r, 30));
        return httpRequest({
          port,
          method: 'GET',
          reqPath: `/api/direct-pipe/${pipeId}/download?tok=${encodeURIComponent(downloadToken)}`,
          headers: { 'x-airbridge-simulated-peer': '1' },
        });
      })();

      const [upRes, dlRes] = await Promise.all([
        uploadPromise,
        downloadPromise,
      ]);
      assert.equal(upRes.statusCode, 200);
      assert.equal(upRes.json.success, true);
      assert.equal(upRes.json.bytes, jsonPayload.length);
      assert.equal(upRes.json.transferred, jsonPayload.length);
      assert.equal(upRes.json.total, jsonPayload.length);
      assert.ok(
        typeof upRes.json.speedBps === 'number' && upRes.json.speedBps > 0,
      );
      assert.equal(dlRes.statusCode, 200);
      assert.equal(dlRes.headers['content-type'], 'application/json');
      assert.equal(
        dlRes.headers['content-disposition'],
        'attachment; filename="report.json"',
      );
      assert.equal(
        dlRes.headers['x-airbridge-relative-path'],
        'project/nested/dir/report.json',
      );
      assert.equal(dlRes.headers['x-airbridge-batch-id'], 'batch_1');
      assert.equal(dlRes.headers['x-airbridge-file-id'], 'f_report_1');
      assert.equal(dlRes.headers['content-length'], String(jsonPayload.length));
      assert.equal(Buffer.compare(dlRes.buffer, jsonPayload), 0);

      // Zero files written to host uploads dir
      const vaultEntries = fs.existsSync(UPLOADS_DIR)
        ? fs.readdirSync(UPLOADS_DIR)
        : [];
      assert.equal(vaultEntries.length, 0);

      // Both participants receive progress and done events
      const bobProgress = await bobConn.waitForMessage(
        (m) => m.type === 'direct_pipe_progress' && m.pipeId === pipeId,
        4000,
        'direct_pipe_progress',
      );
      assert.ok(bobProgress.transferred > 0);
      assert.equal(bobProgress.total, jsonPayload.length);
      assert.equal(bobProgress.batchId, 'batch_1');
      assert.equal(bobProgress.fileId, 'f_report_1');

      const bobDone = await bobConn.waitForMessage(
        (m) => m.type === 'direct_pipe_done' && m.pipeId === pipeId,
        4000,
        'bob direct_pipe_done',
      );
      assert.equal(bobDone.transferred, jsonPayload.length);
      assert.equal(bobDone.batchId, 'batch_1');
      assert.equal(bobDone.fileId, 'f_report_1');

      // Sender (Alice) must NOT receive direct_pipe_done; upload 200 OK is authoritative
      await new Promise((r) => setTimeout(r, 80));
      const aliceDoneMsg = aliceConn.messages.find(
        (m) => m.type === 'direct_pipe_done' && m.pipeId === pipeId,
      );
      assert.equal(aliceDoneMsg, undefined);

      // 4b. Multi-file Live Relay batch delivers files 1..3 sequentially with upload waiting for receiver flush
      const batchPayloads = [
        Buffer.alloc(64 * 1024, 0x31),
        Buffer.alloc(96 * 1024, 0x32),
        Buffer.alloc(32 * 1024, 0x33),
      ];
      for (let i = 0; i < batchPayloads.length; i++) {
        const payload = batchPayloads[i];
        const bOfferRes = await httpRequest({
          port,
          method: 'POST',
          reqPath: '/api/direct-pipe/offer',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': aliceDeviceToken,
          },
          body: JSON.stringify({
            targetId: bobId,
            filename: `batch-${i + 1}.bin`,
            size: payload.length,
            contentType: 'application/octet-stream',
            senderName: 'Alice',
            batchId: 'batch_e2e_sync',
            batchIndex: i + 1,
            batchTotal: batchPayloads.length,
          }),
        });
        assert.equal(bOfferRes.statusCode, 201);
        const bPipeId = bOfferRes.json.offer.pipeId;
        const bTok = bOfferRes.json.downloadToken;

        const bUpPromise = httpRequest({
          port,
          method: 'POST',
          reqPath: `/api/direct-pipe/${bPipeId}/upload`,
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': aliceDeviceToken,
          },
          body: payload,
        });

        const bDlPromise = new Promise((resolve, reject) => {
          setTimeout(() => {
            const req = http.get(
              {
                hostname: '127.0.0.1',
                port,
                path: `/api/direct-pipe/${bPipeId}/download?tok=${encodeURIComponent(bTok)}`,
                headers: { 'x-airbridge-simulated-peer': '1' },
              },
              (res) => {
                const chunks = [];
                res.pause();
                setTimeout(() => {
                  res.on('data', (c) => chunks.push(c));
                  res.on('end', () => {
                    resolve({
                      statusCode: res.statusCode,
                      buffer: Buffer.concat(chunks),
                    });
                  });
                  res.resume();
                }, 40);
              },
            );
            req.on('error', reject);
          }, 15);
        });

        const [bUp, bDl] = await Promise.all([bUpPromise, bDlPromise]);
        assert.equal(bUp.statusCode, 200);
        assert.equal(bUp.json.transferred, payload.length);
        assert.equal(bUp.json.total, payload.length);
        assert.ok(bUp.json.speedBps > 0);
        assert.equal(bDl.statusCode, 200);
        assert.equal(Buffer.compare(bDl.buffer, payload), 0);

        const bBobDone = await bobConn.waitForMessage(
          (m) => m.type === 'direct_pipe_done' && m.pipeId === bPipeId,
          4000,
          `bob direct_pipe_done batch ${i + 1}`,
        );
        assert.equal(bBobDone.transferred, payload.length);
        assert.equal(bBobDone.total, payload.length);
        assert.equal(
          aliceConn.messages.find(
            (m) => m.type === 'direct_pipe_done' && m.pipeId === bPipeId,
          ),
          undefined,
        );
      }

      // 4c. Receiver disconnecting mid-transfer causes upload to fail (502) instead of 200 OK
      const dropFirstChunk = Buffer.alloc(64 * 1024, 0x5a);
      const dropSecondChunk = Buffer.alloc(64 * 1024, 0x5b);
      const dropTotalSize = dropFirstChunk.length + dropSecondChunk.length;
      const dropOfferRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'drop-near-end.bin',
          size: dropTotalSize,
          contentType: 'application/octet-stream',
          senderName: 'Alice',
        }),
      });
      assert.equal(dropOfferRes.statusCode, 201);
      const dropPipeId = dropOfferRes.json.offer.pipeId;
      const dropTok = dropOfferRes.json.downloadToken;

      const dropUpPromise = new Promise((resolve, reject) => {
        const upReq = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: `/api/direct-pipe/${dropPipeId}/upload`,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(dropTotalSize),
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-token': aliceDeviceToken,
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              let json = null;
              try {
                json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {}
              resolve({ statusCode: res.statusCode, json });
            });
          },
        );
        upReq.on('error', reject);
        upReq.write(dropFirstChunk);
        setTimeout(() => {
          if (!upReq.destroyed && !upReq.writableEnded) {
            upReq.end(dropSecondChunk);
          }
        }, 120);
      });

      await new Promise((resolve) => {
        setTimeout(() => {
          const dlReq = http.get(
            {
              hostname: '127.0.0.1',
              port,
              path: `/api/direct-pipe/${dropPipeId}/download?tok=${encodeURIComponent(dropTok)}`,
              headers: { 'x-airbridge-simulated-peer': '1' },
            },
            (res) => {
              res.once('data', () => {
                // Disconnect receiver before the second half arrives
                dlReq.destroy();
                resolve();
              });
            },
          );
          dlReq.on('error', () => {});
        }, 20);
      });

      const dropUpRes = await dropUpPromise;
      assert.equal(dropUpRes.statusCode, 502);
      assert.ok(
        typeof dropUpRes.json?.error === 'string' &&
          dropUpRes.json.error.length > 0,
      );

      // 5. Decline flow notifies sender and cleans up pipe
      const declineOfferRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'declined.bin',
          size: 1024,
        }),
      });
      assert.equal(declineOfferRes.statusCode, 201);
      const declinedPipeId = declineOfferRes.json.offer.pipeId;

      const decRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/direct-pipe/${declinedPipeId}/decline`,
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': bobDeviceToken,
        },
      });
      assert.equal(decRes.statusCode, 200);
      assert.equal(decRes.json.pipeId, declinedPipeId);

      const declinedMsg = await aliceConn.waitForMessage(
        (m) => m.type === 'direct_pipe_declined' && m.pipeId === declinedPipeId,
      );
      assert.equal(declinedMsg.pipeId, declinedPipeId);

      // Subsequent download after decline returns 404
      const postDeclineDl = await httpRequest({
        port,
        method: 'GET',
        reqPath: `/api/direct-pipe/${declinedPipeId}/download`,
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': bobDeviceToken,
        },
      });
      assert.equal(postDeclineDl.statusCode, 404);

      // 6. Mid-stream upload abort tears down pipe and emits direct_pipe_error
      const abortOfferRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'aborted.bin',
          size: 100000,
        }),
      });
      assert.equal(abortOfferRes.statusCode, 201);
      const abortPipeId = abortOfferRes.json.offer.pipeId;
      const abortTok = abortOfferRes.json.downloadToken;

      const abortUploadReq = http.request({
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: `/api/direct-pipe/${abortPipeId}/upload`,
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
      });
      abortUploadReq.on('error', () => {});
      abortUploadReq.write(Buffer.alloc(4096, 0x41));

      const abortDlPromise = new Promise((resolve) => {
        const dlReq = http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: `/api/direct-pipe/${abortPipeId}/download?tok=${encodeURIComponent(abortTok)}`,
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
          (res) => {
            res.once('data', () => {
              // Abort sender mid-stream after receiver starts reading
              abortUploadReq.destroy();
            });
            res.on('error', () => resolve('error'));
            res.on('end', () => resolve('end'));
            res.on('close', () => resolve('close'));
          },
        );
        dlReq.on('error', () => resolve('req_error'));
      });

      await abortDlPromise;
      const abortErrMsg = await bobConn.waitForMessage(
        (m) => m.type === 'direct_pipe_error' && m.pipeId === abortPipeId,
        4000,
        'bob direct_pipe_error',
      );
      assert.ok(
        typeof abortErrMsg.error === 'string' && abortErrMsg.error.length > 0,
      );

      // 6b. Receiver closing download mid-stream tears down pipe, rejects duplicate download with 409, and emits direct_pipe_error
      const rxAbortOfferRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'rx-aborted.bin',
          size: 100000,
        }),
      });
      assert.equal(rxAbortOfferRes.statusCode, 201);
      const rxAbortPipeId = rxAbortOfferRes.json.offer.pipeId;
      const rxAbortTok = rxAbortOfferRes.json.downloadToken;

      const rxUploadReq = http.request({
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: `/api/direct-pipe/${rxAbortPipeId}/upload`,
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
      });
      rxUploadReq.on('error', () => {});
      rxUploadReq.write(Buffer.alloc(4096, 0x42));

      const rxBusyPromise = new Promise((resolve, reject) => {
        const dlReq = http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: `/api/direct-pipe/${rxAbortPipeId}/download?tok=${encodeURIComponent(rxAbortTok)}`,
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
          (res) => {
            res.once('data', async () => {
              try {
                // Second concurrent download attempt must fail with 409 Conflict
                const dupDl = await httpRequest({
                  port,
                  method: 'GET',
                  reqPath: `/api/direct-pipe/${rxAbortPipeId}/download?tok=${encodeURIComponent(rxAbortTok)}`,
                  headers: { 'x-airbridge-simulated-peer': '1' },
                });
                dlReq.destroy();
                rxUploadReq.destroy();
                resolve(dupDl.statusCode);
              } catch (err) {
                reject(err);
              }
            });
          },
        );
        dlReq.on('error', () => {});
      });

      const dupStatus = await rxBusyPromise;
      assert.equal(dupStatus, 409);

      const rxAbortErrMsg = await aliceConn.waitForMessage(
        (m) => m.type === 'direct_pipe_error' && m.pipeId === rxAbortPipeId,
        4000,
        'alice direct_pipe_error on receiver close',
      );
      assert.ok(
        typeof rxAbortErrMsg.error === 'string' &&
          rxAbortErrMsg.error.length > 0,
      );

      // 7. Office Security blocks unauthenticated /api/direct-pipe/offer with 401
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7391';
      state.officeSecurity.requireApproval = false;

      const unauthOffer = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'secret.bin',
          size: 10,
        }),
      });
      assert.equal(unauthOffer.statusCode, 401);

      // Host token still works
      const hostRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
          'x-airbridge-device-id': 'host_dev_1',
        },
        body: JSON.stringify({
          targetId: 'nonexistent_target',
          filename: 'host.bin',
          size: 10,
        }),
      });
      assert.equal(hostRes.statusCode, 404);
    } finally {
      for (const s of sockets) {
        await closeSocket(s);
      }
      state.officeSecurity.enabled = prevSec.enabled;
      state.officeSecurity.pin = prevSec.pin;
      state.officeSecurity.requireApproval = prevSec.requireApproval;
      auth.resetPinAttempts('127.0.0.1');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('validates startOffset and streams resumed Direct Pipe tails with 206 Partial Content', async () => {
    const mgr = createDirectPipeManager();
    // Unit validation parity checks
    assert.throws(
      () =>
        mgr.create({
          senderId: 'alice',
          targetId: 'bob',
          filename: 'a.bin',
          size: 100,
          startOffset: -1,
        }),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET,
    );
    assert.throws(
      () =>
        mgr.create({
          senderId: 'alice',
          targetId: 'bob',
          filename: 'a.bin',
          size: 100,
          startOffset: 100,
        }),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET,
    );
    assert.throws(
      () =>
        mgr.create({
          senderId: 'alice',
          targetId: 'bob',
          filename: 'a.bin',
          size: 100,
          startOffset: 10.5,
        }),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET,
    );
    assert.throws(
      () =>
        mgr.create({
          senderId: 'alice',
          targetId: 'bob',
          filename: 'empty.bin',
          size: 0,
          startOffset: 1,
        }),
      (err) => err && err.code === DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET,
    );
    const zeroOffer = mgr.create({
      senderId: 'alice',
      targetId: 'bob',
      filename: 'empty.bin',
      size: 0,
      startOffset: 0,
    });
    assert.equal(zeroOffer.startOffset, undefined);

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    state.officeSecurity.enabled = false;
    state.officeSecurity.requireApproval = false;

    const sockets = [];
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      const aliceConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Alice`,
        { headers: { 'x-airbridge-simulated-peer': '1' } },
      );
      sockets.push(aliceConn.ws);
      const bobConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Bob`,
        { headers: { 'x-airbridge-simulated-peer': '1' } },
      );
      sockets.push(bobConn.ws);

      const aliceInit = await aliceConn.waitForMessage(
        (m) => m.type === 'init',
      );
      const bobInit = await bobConn.waitForMessage((m) => m.type === 'init');
      const aliceDeviceToken = aliceInit.deviceToken;
      const bobId = bobInit.clientId;

      const fullPayload = Buffer.from(
        'RESUMABLE-NODE-PIPE-'.repeat(2048),
        'utf8',
      );
      const resumeOffset = Math.floor(fullPayload.length / 2);
      const tailPayload = fullPayload.subarray(resumeOffset);

      // Invalid startOffset returns 400
      const badOffer = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'video.mp4',
          size: fullPayload.length,
          startOffset: fullPayload.length,
        }),
      });
      assert.equal(badOffer.statusCode, 400);

      // Valid resumed offer
      const offerRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/direct-pipe/offer',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': aliceDeviceToken,
        },
        body: JSON.stringify({
          targetId: bobId,
          filename: 'video.mp4',
          size: fullPayload.length,
          startOffset: resumeOffset,
          contentType: 'video/mp4',
        }),
      });
      assert.equal(offerRes.statusCode, 201);
      assert.equal(offerRes.json.offer.startOffset, resumeOffset);
      const { pipeId } = offerRes.json.offer;
      const { downloadToken } = offerRes.json;

      const [uploadRes, downloadRes] = await Promise.all([
        httpRequest({
          port,
          method: 'POST',
          reqPath: `/api/direct-pipe/${pipeId}/upload`,
          headers: {
            'Content-Type': 'video/mp4',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': aliceDeviceToken,
          },
          body: tailPayload,
        }),
        httpRequest({
          port,
          method: 'GET',
          reqPath: `/api/direct-pipe/${pipeId}/download?tok=${encodeURIComponent(downloadToken)}`,
          headers: { 'x-airbridge-simulated-peer': '1' },
        }),
      ]);

      assert.equal(uploadRes.statusCode, 200);
      assert.equal(uploadRes.json.bytes, tailPayload.length);
      assert.equal(uploadRes.json.transferred, fullPayload.length);
      assert.equal(uploadRes.json.total, fullPayload.length);

      assert.equal(downloadRes.statusCode, 206);
      assert.equal(
        downloadRes.headers['x-airbridge-start-offset'],
        String(resumeOffset),
      );
      assert.equal(
        downloadRes.headers['content-range'],
        `bytes ${resumeOffset}-${fullPayload.length - 1}/${fullPayload.length}`,
      );
      assert.equal(
        downloadRes.headers['content-length'],
        String(tailPayload.length),
      );
      assert.deepEqual(downloadRes.buffer, tailPayload);
    } finally {
      for (const s of sockets) {
        await closeSocket(s);
      }
      state.officeSecurity.enabled = prevSec.enabled;
      state.officeSecurity.pin = prevSec.pin;
      state.officeSecurity.requireApproval = prevSec.requireApproval;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
