const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-expired-target-http-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { StateStore } = require('../lib/stateStore');
const {
  isClientPermittedForFile,
  isRestrictedTargetedMeta,
  issueDeviceToken,
} = require('../middleware/auth');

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

describe('Expired targeted files', () => {
  it('keeps deny marker on expiry, drops recipients and senderId, and stays idempotent', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-expired-target-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: false,
      });
      const filePath = path.join(tempDir, 'private.txt');
      const expiresAt = Date.now() - 1000;
      fs.writeFileSync(filePath, 'private contents');

      store.setTargetedFile('private.txt', {
        recipientIds: ['dev_alice'],
        senderId: 'dev_sender',
        maxDownloads: 5,
        downloadCount: 2,
        expiresAt,
      });
      store.setTargetedFile('no-expiry-zero.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: 0,
      });
      store.setKnownDeviceIp('dev_sender', '192.0.2.10');
      store.setKnownDeviceIp('dev_bob', '192.0.2.20');

      const makeReq = (deviceId, ip) => ({
        headers: {
          'x-airbridge-simulated-peer': '1',
          ...(deviceId
            ? {
                'x-airbridge-device-id': deviceId,
                'x-airbridge-device-token': issueDeviceToken(deviceId),
              }
            : {}),
        },
        query: {},
        socket: { remoteAddress: ip },
      });

      const peerReq = makeReq('dev_bob', '192.0.2.20');
      const aliceReq = makeReq('dev_alice', '192.0.2.30');
      const senderReq = makeReq('dev_sender', '192.0.2.10');
      const anonReq = makeReq(null, '192.0.2.40');

      assert.equal(
        isClientPermittedForFile(peerReq, store, 'private.txt').permitted,
        false,
      );
      assert.equal(store.pruneExpiredTargetedFiles(), 1);

      const marker = store.getTargetedFile('private.txt');
      assert.deepEqual(marker, {
        recipientIds: [],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt,
      });
      assert.equal(isRestrictedTargetedMeta(marker), true);
      assert.equal(
        isClientPermittedForFile(peerReq, store, 'private.txt').permitted,
        false,
      );
      assert.equal(
        isClientPermittedForFile(aliceReq, store, 'private.txt').permitted,
        false,
      );
      assert.equal(
        isClientPermittedForFile(senderReq, store, 'private.txt').permitted,
        false,
      );
      assert.equal(
        isClientPermittedForFile(anonReq, store, 'private.txt').permitted,
        false,
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'private contents');

      // Second prune pass is idempotent
      assert.equal(store.pruneExpiredTargetedFiles(), 0);

      // expiresAt: 0 must not be treated as expired
      const zeroExpiryMeta = store.getTargetedFile('no-expiry-zero.txt');
      assert.deepEqual(zeroExpiryMeta?.recipientIds, ['dev_alice']);

      // Explicit file removal clears the deny marker
      assert.equal(store.removeTargetedFile('private.txt'), true);
      assert.equal(store.getTargetedFile('private.txt'), null);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('denies access at the exact expiresAt === now boundary', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-expired-boundary-'),
    );
    const originalNow = Date.now;
    try {
      const fixedNow = 1_800_000_000_000;
      Date.now = () => fixedNow;

      const store = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: false,
      });
      store.setTargetedFile('boundary.txt', {
        recipientIds: ['dev_alice'],
        senderId: 'dev_sender',
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: fixedNow,
      });

      assert.equal(store.pruneExpiredTargetedFiles(fixedNow), 1);

      const peerReq = {
        headers: { 'x-airbridge-simulated-peer': '1' },
        query: {},
        socket: { remoteAddress: '192.0.2.50' },
      };
      const result = isClientPermittedForFile(peerReq, store, 'boundary.txt');
      assert.equal(result.permitted, false);
      assert.match(result.reason, /expired/i);
    } finally {
      Date.now = originalNow;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps expired targeted files hidden and forbidden over HTTP after pruning', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const form = new FormData();
      form.append('recipients', JSON.stringify(['dev_alice']));
      form.append('expiresMinutes', '1');
      form.append('files', new Blob(['top secret payload']), 'private.txt');

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('dev_sender'),
        body: form,
      });
      assert.equal(uploadRes.status, 200);

      // Before expiry: non-recipient is forbidden
      const beforeRes = await fetch(`${baseUrl}/api/files/private.txt`, {
        headers: peerHeaders('dev_bob'),
      });
      assert.equal(beforeRes.status, 403);

      // Expire the entry and run cleanup
      const meta = stateStore.getTargetedFile('private.txt');
      assert.ok(meta);
      stateStore.setTargetedFile('private.txt', {
        ...meta,
        expiresAt: Date.now() - 1000,
      });
      assert.equal(stateStore.pruneExpiredTargetedFiles(), 1);

      // After cleanup: non-recipient, recipient, and sender are all denied
      for (const devId of ['dev_bob', 'dev_alice', 'dev_sender']) {
        const resGet = await fetch(`${baseUrl}/api/files/private.txt`, {
          headers: peerHeaders(devId),
        });
        assert.equal(resGet.status, 403);

        const resRanged = await fetch(
          `${baseUrl}/api/files-ranged/private.txt`,
          {
            headers: { ...peerHeaders(devId), Range: 'bytes=0-4' },
          },
        );
        assert.equal(resRanged.status, 403);

        const resRaw = await fetch(`${baseUrl}/api/files-raw/private.txt`, {
          headers: peerHeaders(devId),
        });
        assert.equal(resRaw.status, 403);

        const resDelete = await fetch(`${baseUrl}/api/files/private.txt`, {
          method: 'DELETE',
          headers: peerHeaders(devId),
        });
        assert.equal(resDelete.status, 403);

        const resList = await fetch(`${baseUrl}/api/files`, {
          headers: peerHeaders(devId),
        });
        assert.equal(resList.status, 200);
        const listJson = await resList.json();
        const names = (listJson.files || []).map((f) => f.name);
        assert.equal(names.includes('private.txt'), false);
      }

      // Host can still access the file
      const hostRes = await fetch(`${baseUrl}/api/files/private.txt`);
      assert.equal(hostRes.status, 200);
      assert.equal(await hostRes.text(), 'top secret payload');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
