const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-batch-zip-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_MAX_BATCH_ZIP_PATHS = '5';

const { server, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

function peerHeaders(deviceId, extra = {}) {
  return {
    'x-airbridge-device-id': deviceId,
    'x-airbridge-device-token': issueDeviceToken(deviceId),
    'x-airbridge-simulated-peer': 'true',
    ...extra,
  };
}

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function connectSocket(port, deviceId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(deviceId)}`,
      {
        headers: peerHeaders(deviceId),
      },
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
      reject(
        Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), {
          statusCode: res.statusCode,
        }),
      );
    });
    ws.once('error', reject);
  });
}

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function collectMessages(ws, predicate, count, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const matched = [];
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(
        new Error(
          `Timed out waiting for ${count} messages (received ${matched.length})`,
        ),
      );
    }, timeoutMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) {
          matched.push(msg);
          if (matched.length >= count) {
            clearTimeout(timer);
            ws.off('message', onMessage);
            resolve(matched);
          }
        }
      } catch {}
    };
    ws.on('message', onMessage);
  });
}

/**
 * Extracts file entry names from a ZIP buffer by scanning Central Directory headers (PK\x01\x02).
 */
function parseZipEntryNames(buf) {
  const names = [];
  for (let i = 0; i <= buf.length - 46; i++) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x01 &&
      buf[i + 3] === 0x02
    ) {
      const nameLen = buf.readUInt16LE(i + 28);
      const extraLen = buf.readUInt16LE(i + 30);
      const commentLen = buf.readUInt16LE(i + 32);
      const nameStart = i + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd <= buf.length) {
        names.push(buf.subarray(nameStart, nameEnd).toString('utf8'));
        i = nameEnd + extraLen + commentLen - 1;
      }
    }
  }
  return names;
}

describe('Server-tagged auto-save broadcasts and /api/download-batch-zip', () => {
  it('tags files_uploaded per recipient with isSelfUpload and groups coalesced uploads by senderDeviceId', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sockets = [];

    try {
      // Two different peers with identical default name "MacBook"
      const { ws: uploaderWs } = await connectSocket(port, 'dev_mac_uploader');
      const { ws: peerWs } = await connectSocket(port, 'dev_mac_peer');
      sockets.push(uploaderWs, peerWs);

      // 1. Standard /api/upload from dev_mac_uploader
      const uploaderMsgP = collectMessages(
        uploaderWs,
        (m) => m.type === 'files_uploaded',
        1,
      );
      const peerMsgP = collectMessages(
        peerWs,
        (m) => m.type === 'files_uploaded',
        1,
      );

      const form = new FormData();
      form.append('sender', 'MacBook');
      form.append(
        'files',
        new Blob(['hello world'], { type: 'text/plain' }),
        'self-check.txt',
      );

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_mac_uploader'),
        body: form,
      });
      assert.equal(uploadRes.status, 200);

      const [[uploaderEvent], [peerEvent]] = await Promise.all([
        uploaderMsgP,
        peerMsgP,
      ]);
      assert.equal(uploaderEvent.isSelfUpload, true);
      assert.equal(uploaderEvent.senderDeviceId, 'dev_mac_uploader');
      assert.equal(peerEvent.isSelfUpload, false);
      assert.equal(peerEvent.senderDeviceId, 'dev_mac_uploader');
      assert.equal(peerEvent.files.length, 1);

      // 2. Concurrent uploads from two different devices within the 150ms coalescing window
      const uploaderConcurrentP = collectMessages(
        uploaderWs,
        (m) => m.type === 'files_uploaded',
        2,
      );
      const peerConcurrentP = collectMessages(
        peerWs,
        (m) => m.type === 'files_uploaded',
        2,
      );

      const formA = new FormData();
      formA.append('sender', 'MacBook');
      formA.append(
        'files',
        new Blob(['from A'], { type: 'text/plain' }),
        'concurrent-a.txt',
      );

      const formB = new FormData();
      formB.append('sender', 'MacBook');
      formB.append(
        'files',
        new Blob(['from B'], { type: 'text/plain' }),
        'concurrent-b.txt',
      );

      const [resA, resB] = await Promise.all([
        fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders('dev_mac_uploader'),
          body: formA,
        }),
        fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders('dev_mac_peer'),
          body: formB,
        }),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);

      const [uploaderEvents, peerEvents] = await Promise.all([
        uploaderConcurrentP,
        peerConcurrentP,
      ]);
      const uploaderSelf = uploaderEvents.find(
        (e) => e.senderDeviceId === 'dev_mac_uploader',
      );
      const uploaderOther = uploaderEvents.find(
        (e) => e.senderDeviceId === 'dev_mac_peer',
      );
      assert.ok(
        uploaderSelf && uploaderOther,
        'Both sender groups should be broadcast separately',
      );
      assert.equal(uploaderSelf.isSelfUpload, true);
      assert.equal(uploaderOther.isSelfUpload, false);

      const peerSelf = peerEvents.find(
        (e) => e.senderDeviceId === 'dev_mac_peer',
      );
      const peerOther = peerEvents.find(
        (e) => e.senderDeviceId === 'dev_mac_uploader',
      );
      assert.ok(peerSelf && peerOther);
      assert.equal(peerSelf.isSelfUpload, true);
      assert.equal(peerOther.isSelfUpload, false);

      // 3. Parallel chunk upload (/api/upload-parallel) forwards senderDeviceId
      const parallelUploaderP = collectMessages(
        uploaderWs,
        (m) => m.type === 'files_uploaded',
        1,
      );
      const parallelPeerP = collectMessages(
        peerWs,
        (m) => m.type === 'files_uploaded',
        1,
      );

      const chunkBuf = Buffer.from('parallel-chunk-payload');
      const parallelForm = new FormData();
      parallelForm.append('fileId', 'parallel_test_001');
      parallelForm.append('filename', 'parallel-note.txt');
      parallelForm.append('relativePath', 'parallel-note.txt');
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append('chunkSize', String(chunkBuf.length));
      parallelForm.append('fileSize', String(chunkBuf.length));
      parallelForm.append('sender', 'MacBook');
      parallelForm.append(
        'chunk',
        new Blob([chunkBuf], { type: 'application/octet-stream' }),
        'chunk',
      );

      const parallelRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: peerHeaders('dev_mac_uploader'),
        body: parallelForm,
      });
      assert.equal(parallelRes.status, 200);

      const [[pUploaderEvt], [pPeerEvt]] = await Promise.all([
        parallelUploaderP,
        parallelPeerP,
      ]);
      assert.equal(pUploaderEvt.isSelfUpload, true);
      assert.equal(pUploaderEvt.senderDeviceId, 'dev_mac_uploader');
      assert.equal(pPeerEvt.isSelfUpload, false);
      assert.equal(pPeerEvt.senderDeviceId, 'dev_mac_uploader');

      // 4. Camera snap upload (/api/upload-snap) forwards senderDeviceId
      const snapUploaderP = collectMessages(
        uploaderWs,
        (m) => m.type === 'files_uploaded',
        1,
      );
      const snapPeerP = collectMessages(
        peerWs,
        (m) => m.type === 'files_uploaded',
        1,
      );

      const snapForm = new FormData();
      snapForm.append('sender', 'MacBook');
      snapForm.append(
        'file',
        new Blob(['fake-jpg-bytes'], { type: 'image/jpeg' }),
        'snap-test.jpg',
      );

      const snapRes = await fetch(`${baseUrl}/api/upload-snap`, {
        method: 'POST',
        headers: peerHeaders('dev_mac_uploader'),
        body: snapForm,
      });
      assert.equal(snapRes.status, 200);

      const [[sUploaderEvt], [sPeerEvt]] = await Promise.all([
        snapUploaderP,
        snapPeerP,
      ]);
      assert.equal(sUploaderEvt.isSelfUpload, true);
      assert.equal(sUploaderEvt.senderDeviceId, 'dev_mac_uploader');
      assert.equal(sPeerEvt.isSelfUpload, false);
      assert.equal(sPeerEvt.senderDeviceId, 'dev_mac_uploader');
    } finally {
      await Promise.all(sockets.map(closeSocket));
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('streams only requested permitted files from POST /api/download-batch-zip and rejects traversal, symlinks, and unauthorized entries with 403', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      fs.mkdirSync(path.join(UPLOADS_DIR, 'album'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'batch-a.txt'), 'alpha-content');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'album', 'batch-b.txt'),
        'beta-content',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'unrelated.txt'),
        'should-not-be-included',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'targeted-secret.txt'),
        'bob-only-secret',
      );

      // Outside file + symlink inside vault
      const outsideFile = path.join(TEST_ROOT_DIR, 'outside-secret.txt');
      fs.writeFileSync(outsideFile, 'outside-vault-secret');
      const symlinkPath = path.join(UPLOADS_DIR, 'escape-link.txt');
      try {
        fs.unlinkSync(symlinkPath);
      } catch {}
      fs.symlinkSync(outsideFile, symlinkPath);

      // Mark targeted-secret.txt as targeted only to dev_bob with maxDownloads = 1
      stateStore.setTargetedFile('targeted-secret.txt', {
        recipientIds: ['dev_bob'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: null,
      });

      // 1. Valid filtered batch ZIP includes only requested files
      const validRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          paths: ['batch-a.txt', 'album/batch-b.txt'],
          filename: 'AirBridge_Drop_Test.zip',
        }),
      });
      assert.equal(validRes.status, 200);
      assert.equal(validRes.headers.get('content-type'), 'application/zip');
      const zipBuf = Buffer.from(await validRes.arrayBuffer());
      const entryNames = parseZipEntryNames(zipBuf).sort();
      assert.deepEqual(entryNames, ['album/batch-b.txt', 'batch-a.txt']);

      // 2. Path traversal entries rejected with 403
      for (const badPath of [
        '../outside-secret.txt',
        'album/../../outside-secret.txt',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        'escape-link.txt',
      ]) {
        const res = await fetch(`${baseUrl}/api/download-batch-zip`, {
          method: 'POST',
          headers: peerHeaders('dev_alice', {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({ paths: ['batch-a.txt', badPath] }),
        });
        assert.equal(res.status, 403, `Expected 403 for bad path: ${badPath}`);
      }

      // 3. Unauthorized peer requesting targeted file rejected with 403
      const unauthRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['batch-a.txt', 'targeted-secret.txt'] }),
      });
      assert.equal(unauthRes.status, 403);

      // 4. Permitted recipient (dev_bob) succeeds once, then 2nd attempt hits maxDownloads -> 403
      const bobFirst = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_bob', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ paths: ['batch-a.txt', 'targeted-secret.txt'] }),
      });
      assert.equal(bobFirst.status, 200);
      const bobZipEntries = parseZipEntryNames(
        Buffer.from(await bobFirst.arrayBuffer()),
      ).sort();
      assert.deepEqual(bobZipEntries, ['batch-a.txt', 'targeted-secret.txt']);

      const bobSecond = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_bob', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ paths: ['targeted-secret.txt'] }),
      });
      assert.equal(bobSecond.status, 403);

      // 5. Path count bound (AIRBRIDGE_MAX_BATCH_ZIP_PATHS=5) and invalid body -> 400
      const tooManyRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['a', 'b', 'c', 'd', 'e', 'f'] }),
      });
      assert.equal(tooManyRes.status, 400);

      const emptyRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: [] }),
      });
      assert.equal(emptyRes.status, 400);

      // 6. Underscore-heavy filename sanitizes in linear time (no ReDoS backtracking)
      const t0 = performance.now();
      const redosRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          paths: ['batch-a.txt'],
          filename: `___a${'_'.repeat(80000)}b___.ZIP`,
        }),
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(redosRes.status, 200);
      assert.ok(
        elapsedMs < 2000,
        `Expected linear-time filename sanitization, took ${elapsedMs.toFixed(1)}ms`,
      );
      const disposition = redosRes.headers.get('content-disposition') || '';
      assert.ok(
        disposition.includes(`filename="a${'_'.repeat(119)}.zip"`),
        `Unexpected Content-Disposition: ${disposition}`,
      );

      // 7. Reject dot-prefixed hidden files and .part staging paths inside vault -> 403
      fs.writeFileSync(path.join(UPLOADS_DIR, '.hidden-secret'), 'secret');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'album', '.partial.part'),
        'chunk',
      );
      const hiddenRootRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['.hidden-secret'] }),
      });
      assert.equal(hiddenRootRes.status, 403);
      const hiddenNestedRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['album/.partial.part'] }),
      });
      assert.equal(hiddenNestedRes.status, 403);

      // 8. Deterministic first-error ordering (symlink 403 before invalid empty 400, and vice versa)
      const symlinkFirstRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['escape-link.txt', ''] }),
      });
      assert.equal(symlinkFirstRes.status, 403);

      const emptyFirstRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
        method: 'POST',
        headers: peerHeaders('dev_alice', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ paths: ['', 'escape-link.txt'] }),
      });
      assert.equal(emptyFirstRes.status, 400);

      // 9. Single-pass canonicalization: shared ancestors are lstat'd once and no duplicate trailing lstat occurs
      const deepDir = path.join(UPLOADS_DIR, 'deep_a', 'deep_b', 'deep_c');
      fs.mkdirSync(deepDir, { recursive: true });
      const nestedRelPaths = [];
      for (let i = 0; i < 4; i++) {
        const rel = `deep_a/deep_b/deep_c/nested_${i}.txt`;
        fs.writeFileSync(path.join(UPLOADS_DIR, rel), `nested-body-${i}`);
        nestedRelPaths.push(rel);
      }

      let lstatCount = 0;
      const origLstat = fs.promises.lstat.bind(fs.promises);
      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        return origLstat(...args);
      };
      try {
        const nestedRes = await fetch(`${baseUrl}/api/download-batch-zip`, {
          method: 'POST',
          headers: peerHeaders('dev_alice', {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({
            paths: [...nestedRelPaths, nestedRelPaths[0]],
          }),
        });
        assert.equal(nestedRes.status, 200);
        const nestedEntries = parseZipEntryNames(
          Buffer.from(await nestedRes.arrayBuffer()),
        );
        assert.deepEqual(nestedEntries, nestedRelPaths);
        // 3 shared dirs + 5 leaf checks (4 unique + 1 dup input) = 8 lstat calls (previously 5 * 9 = 45)
        assert.ok(
          lstatCount <= 10,
          `Expected <= 10 lstat calls with single-pass canonicalize, got ${lstatCount}`,
        );
      } finally {
        fs.promises.lstat = origLstat;
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
