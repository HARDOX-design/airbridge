const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function verifyStoredZipBuffer(zipBuf, folderDir) {
  assert.ok(zipBuf.length >= 22, 'ZIP buffer too small for EOCD');
  const eocdOffset = zipBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0, 'Missing EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50, 'Invalid central directory signature');
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, 'Invalid local file header signature');
    const lfhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = zipBuf.subarray(dataStart, dataStart + compSize);
    assert.equal(compSize, uncompSize);
    const expected = fs.readFileSync(path.join(folderDir, path.basename(name)));
    assert.equal(data.equals(expected), true, `Expected ZIP payload for ${name} to match disk file`);
    names.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-shared-catalog-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const {
  issueSession,
  issueDeviceToken,
  extractVerifiedSession,
  getClientDeviceId,
  isClientPermittedForFile,
} = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function createServer() {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function peerHeaders(deviceId) {
  return {
    'x-airbridge-simulated-peer': 'true',
    'x-airbridge-device-token': issueDeviceToken(deviceId),
  };
}

describe('Shared Async Vault Catalog & Per-Request Auth Memoization', () => {
  it('coalesces concurrent peer GET /api/files with targeted files, hits warm cache with 0 disk walks, and reflects live rule changes', async () => {
    const { server, baseUrl } = await createServer();
    const origReaddir = fs.promises.readdir;
    const origLstat = fs.promises.lstat;
    const origReaddirSync = fs.readdirSync;
    const origLstatSync = fs.lstatSync;

    try {
      const folderPath = path.join(UPLOADS_DIR, 'catalog_shared');
      fs.mkdirSync(folderPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'public.txt'), 'public-bytes');
      fs.writeFileSync(path.join(folderPath, 'alice_secret.txt'), 'secret-for-alice');
      fs.writeFileSync(path.join(folderPath, 'expiring.txt'), 'expires-soon');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'root_secret.txt'), 'root-only-alice');

      stateStore.setTargetedFile('catalog_shared/alice_secret.txt', { recipientIds: ['peer_alice'] });
      stateStore.setTargetedFile('catalog_shared/expiring.txt', {
        recipientIds: ['peer_bob'],
        expiresAt: Date.now() + 60_000,
        maxDownloads: 1,
        downloadCount: 0,
      });
      stateStore.setTargetedFile('root_secret.txt', { recipientIds: ['peer_alice'] });

      // Invalidate cache cleanly so the next batch starts cold
      fs.writeFileSync(path.join(UPLOADS_DIR, 'kick_cache.txt'), 'kick');
      const kickRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'kick_cache.txt' }),
      });
      assert.equal(kickRes.status, 200);

      let syncCalls = 0;
      fs.readdirSync = function (...args) {
        syncCalls++;
        return origReaddirSync.apply(this, args);
      };
      fs.lstatSync = function (...args) {
        syncCalls++;
        return origLstatSync.apply(this, args);
      };

      const readdirCalls = [];
      const lstatCalls = [];
      fs.promises.readdir = async function (targetPath, ...args) {
        readdirCalls.push(path.resolve(String(targetPath)));
        await new Promise((r) => setTimeout(r, 25));
        return origReaddir.call(this, targetPath, ...args);
      };
      fs.promises.lstat = async function (targetPath, ...args) {
        lstatCalls.push(path.resolve(String(targetPath)));
        return origLstat.call(this, targetPath, ...args);
      };

      // 1. Six concurrent peer requests must coalesce into ONE top-level readdir and ONE folder readdir
      const [bob1, bob2, bob3, alice1, alice2, host1] = await Promise.all([
        fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_bob') }),
        fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_bob') }),
        fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_charlie') }),
        fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_alice') }),
        fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_alice') }),
        fetch(`${baseUrl}/api/files`),
      ]);

      const bobData = await bob1.json();
      const bob2Data = await bob2.json();
      const charlieData = await bob3.json();
      const aliceData = await alice1.json();
      const alice2Data = await alice2.json();
      const hostData = await host1.json();

      assert.equal(bobData.files.find((f) => f.name === 'catalog_shared')?.fileCount, 2);
      assert.equal(bob2Data.files.find((f) => f.name === 'catalog_shared')?.fileCount, 2);
      assert.equal(charlieData.files.find((f) => f.name === 'catalog_shared')?.fileCount, 1);
      assert.equal(aliceData.files.find((f) => f.name === 'catalog_shared')?.fileCount, 2);
      assert.equal(alice2Data.files.find((f) => f.name === 'catalog_shared')?.fileCount, 2);
      assert.equal(hostData.files.find((f) => f.name === 'catalog_shared')?.fileCount, 3);
      assert.equal(bobData.files.some((f) => f.name === 'root_secret.txt'), false);
      assert.equal(aliceData.files.some((f) => f.name === 'root_secret.txt'), true);
      assert.equal(hostData.files.some((f) => f.name === 'root_secret.txt'), true);

      const rootReaddirs = readdirCalls.filter((p) => p === path.resolve(UPLOADS_DIR)).length;
      const folderReaddirs = readdirCalls.filter((p) => p === path.resolve(folderPath)).length;
      assert.equal(rootReaddirs, 1, `Expected 1 coalesced root readdir, got ${rootReaddirs}`);
      assert.equal(folderReaddirs, 1, `Expected 1 coalesced folder readdir, got ${folderReaddirs}`);
      assert.equal(syncCalls, 0, 'Must not invoke fs.readdirSync or fs.lstatSync');

      // 2. Subsequent warm requests hit cachedFilesList with ZERO disk I/O
      readdirCalls.length = 0;
      lstatCalls.length = 0;

      const warmBob = await fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_bob') }).then((r) => r.json());
      assert.equal(warmBob.files.find((f) => f.name === 'catalog_shared')?.fileCount, 2);
      assert.equal(readdirCalls.length, 0, 'Warm peer GET /api/files must not call fs.promises.readdir');
      assert.equal(lstatCalls.length, 0, 'Warm peer GET /api/files must not call fs.promises.lstat');

      // 3. Live expiration / download exhaustion takes effect immediately even on warm cache hits
      const expMeta = stateStore.getTargetedFile('catalog_shared/expiring.txt');
      expMeta.expiresAt = Date.now() - 1000;

      const afterExpireBob = await fetch(`${baseUrl}/api/files`, { headers: peerHeaders('peer_bob') }).then((r) => r.json());
      assert.equal(afterExpireBob.files.find((f) => f.name === 'catalog_shared')?.fileCount, 1);
      assert.equal(readdirCalls.length, 0, 'Live permission check on warm hit must not re-walk disk');
    } finally {
      fs.promises.readdir = origReaddir;
      fs.promises.lstat = origLstat;
      fs.readdirSync = origReaddirSync;
      fs.lstatSync = origLstatSync;
      stateStore.removeTargetedFile('catalog_shared/alice_secret.txt');
      stateStore.removeTargetedFile('catalog_shared/expiring.txt');
      stateStore.removeTargetedFile('root_secret.txt');
      await new Promise((r) => server.close(r));
    }
  });

  it('reuses shared folder catalog across 6-channel byte-range targeted ZIP downloads and folder manifests', async () => {
    const { server, baseUrl } = await createServer();
    const origReaddir = fs.promises.readdir;
    const origReaddirSync = fs.readdirSync;
    const origLstatSync = fs.lstatSync;

    try {
      const folderPath = path.join(UPLOADS_DIR, 'targeted_range_zip');
      fs.mkdirSync(folderPath, { recursive: true });
      for (let i = 0; i < 12; i++) {
        fs.writeFileSync(path.join(folderPath, `item_${i}.txt`), `payload-${i}-`.repeat(20));
      }
      fs.writeFileSync(path.join(folderPath, 'only_alice.txt'), 'classified-alice-payload');

      const exclusiveFolder = path.join(UPLOADS_DIR, 'alice_only_folder');
      fs.mkdirSync(exclusiveFolder, { recursive: true });
      fs.writeFileSync(path.join(exclusiveFolder, 'private.txt'), 'private-content');

      stateStore.setTargetedFile('targeted_range_zip/only_alice.txt', { recipientIds: ['peer_alice'] });
      stateStore.setTargetedFile('alice_only_folder/private.txt', { recipientIds: ['peer_alice'] });

      let syncCalls = 0;
      fs.readdirSync = function (...args) {
        syncCalls++;
        return origReaddirSync.apply(this, args);
      };
      fs.lstatSync = function (...args) {
        syncCalls++;
        return origLstatSync.apply(this, args);
      };

      const folderReaddirs = [];
      const rootReaddirs = [];
      fs.promises.readdir = async function (targetPath, ...args) {
        const resolved = path.resolve(String(targetPath));
        if (resolved === path.resolve(folderPath)) folderReaddirs.push(resolved);
        if (resolved === path.resolve(UPLOADS_DIR)) rootReaddirs.push(resolved);
        return origReaddir.call(this, targetPath, ...args);
      };

      // 1. Targeted peer HEAD + 6 parallel byte-range GETs on /api/download-folder/targeted_range_zip
      const bobHdrs = peerHeaders('peer_bob');
      const headRes = await fetch(`${baseUrl}/api/download-folder/targeted_range_zip?compress=0`, {
        method: 'HEAD',
        headers: bobHdrs,
      });
      assert.equal(headRes.status, 200);
      const totalLen = Number(headRes.headers.get('content-length'));
      assert.ok(totalLen > 0);

      const sliceSize = Math.ceil(totalLen / 6);
      const parts = await Promise.all(
        Array.from({ length: 6 }, (_, i) => {
          const start = i * sliceSize;
          const end = Math.min(totalLen - 1, start + sliceSize - 1);
          return fetch(`${baseUrl}/api/download-folder/targeted_range_zip?compress=0`, {
            headers: { ...bobHdrs, Range: `bytes=${start}-${end}` },
          }).then(async (r) => {
            assert.equal(r.status, 206);
            return Buffer.from(await r.arrayBuffer());
          });
        })
      );
      const bobZip = Buffer.concat(parts);
      assert.equal(bobZip.length, totalLen);
      assert.equal(bobZip.includes(Buffer.from('classified-alice-payload')), false);
      assert.equal(folderReaddirs.length, 1, `Expected 1 folder readdir across HEAD + 6 targeted range channels, got ${folderReaddirs.length}`);

      const zipNames = verifyStoredZipBuffer(bobZip, folderPath);
      assert.equal(zipNames.length, 12);
      assert.equal(zipNames.some((n) => n.includes('only_alice.txt')), false);

      // 2. Targeted peer GET /api/folder-manifest/targeted_range_zip reuses the warm folder catalog (0 extra walks!)
      const manifestRes = await fetch(`${baseUrl}/api/folder-manifest/targeted_range_zip`, {
        headers: bobHdrs,
      });
      assert.equal(manifestRes.status, 200);
      const manifestData = await manifestRes.json();
      assert.equal(manifestData.files.length, 12);
      assert.equal(manifestData.files.some((f) => f.relativePath.includes('only_alice.txt')), false);
      assert.equal(folderReaddirs.length, 1, 'Warm /api/folder-manifest/* must reuse cached folder catalog');

      // 3. Targeted peer GET /api/folder-manifest/alice_only_folder returns 403 when all files are excluded
      const forbiddenManifest = await fetch(`${baseUrl}/api/folder-manifest/alice_only_folder`, {
        headers: bobHdrs,
      });
      assert.equal(forbiddenManifest.status, 403);

      // 4. Targeted peer HEAD + 4 parallel byte-range GETs on /api/download-zip + /api/folder-manifest share root catalog
      rootReaddirs.length = 0;
      const rootHead = await fetch(`${baseUrl}/api/download-zip?compress=0`, {
        method: 'HEAD',
        headers: bobHdrs,
      });
      assert.equal(rootHead.status, 200);
      const rootLen = Number(rootHead.headers.get('content-length'));
      const rootSlice = Math.ceil(rootLen / 4);
      const rootParts = await Promise.all(
        Array.from({ length: 4 }, (_, i) => {
          const start = i * rootSlice;
          const end = Math.min(rootLen - 1, start + rootSlice - 1);
          return fetch(`${baseUrl}/api/download-zip?compress=0`, {
            headers: { ...bobHdrs, Range: `bytes=${start}-${end}` },
          }).then(async (r) => {
            assert.equal(r.status, 206);
            return Buffer.from(await r.arrayBuffer());
          });
        })
      );
      const rootZip = Buffer.concat(rootParts);
      assert.equal(rootZip.length, rootLen);
      assert.equal(rootZip.includes(Buffer.from('classified-alice-payload')), false);
      assert.equal(rootZip.includes(Buffer.from('private-content')), false);

      const rootManifest = await fetch(`${baseUrl}/api/folder-manifest`, { headers: bobHdrs });
      assert.equal(rootManifest.status, 200);
      const rootManifestData = await rootManifest.json();
      assert.equal(rootManifestData.files.some((f) => f.relativePath.includes('only_alice.txt')), false);
      assert.equal(rootManifestData.files.some((f) => f.relativePath.includes('private.txt')), false);
      assert.equal(rootReaddirs.length, 1, `Expected 1 root readdir across /download-zip HEAD + 4 ranges + /folder-manifest, got ${rootReaddirs.length}`);
      assert.equal(syncCalls, 0, 'Must not invoke fs.readdirSync or fs.lstatSync');
    } finally {
      fs.promises.readdir = origReaddir;
      fs.readdirSync = origReaddirSync;
      fs.lstatSync = origLstatSync;
      stateStore.removeTargetedFile('targeted_range_zip/only_alice.txt');
      stateStore.removeTargetedFile('alice_only_folder/private.txt');
      await new Promise((r) => server.close(r));
    }
  });

  it('executes HMAC-SHA256 verification at most once per request across hundreds of targeted file checks', () => {
    const origCreateHmac = crypto.createHmac;
    let hmacCalls = 0;
    crypto.createHmac = function (...args) {
      hmacCalls++;
      return origCreateHmac.apply(this, args);
    };

    try {
      // Prepare 300 targeted files
      for (let i = 0; i < 300; i++) {
        stateStore.setTargetedFile(`hmac_folder/file_${i}.txt`, { recipientIds: ['peer_hmac_alice'] });
      }

      // 1. Request authenticated with a signed session cookie
      const sessionToken = origCreateHmac ? (() => {
        const before = hmacCalls;
        const tok = issueSession('10.0.0.42', 'peer_hmac_alice');
        hmacCalls = before; // Do not count token issuance
        return tok;
      })() : '';

      const sessionReq = {
        headers: {
          cookie: `airbridge_session=${encodeURIComponent(sessionToken)}`,
          'x-airbridge-simulated-peer': 'true',
        },
        socket: { remoteAddress: '10.0.0.42' },
      };

      for (let i = 0; i < 300; i++) {
        const res = isClientPermittedForFile(sessionReq, stateStore, `hmac_folder/file_${i}.txt`);
        assert.equal(res.permitted, true);
      }
      assert.equal(extractVerifiedSession(sessionReq)?.deviceId, 'peer_hmac_alice');
      assert.equal(getClientDeviceId(sessionReq), 'peer_hmac_alice');
      assert.equal(hmacCalls, 1, `Expected exactly 1 HMAC-SHA256 verification for 300 targeted files (session cookie), got ${hmacCalls}`);

      // 2. Request authenticated with a signed device identity token header
      hmacCalls = 0;
      const devToken = (() => {
        const before = hmacCalls;
        const tok = issueDeviceToken('peer_hmac_bob');
        hmacCalls = before;
        return tok;
      })();

      const deviceReq = {
        headers: {
          'x-airbridge-device-token': devToken,
          'x-airbridge-simulated-peer': 'true',
        },
        socket: { remoteAddress: '10.0.0.43' },
      };

      for (let i = 0; i < 300; i++) {
        const res = isClientPermittedForFile(deviceReq, stateStore, `hmac_folder/file_${i}.txt`);
        assert.equal(res.permitted, false);
      }
      assert.equal(getClientDeviceId(deviceReq), 'peer_hmac_bob');
      assert.equal(hmacCalls, 1, `Expected exactly 1 HMAC-SHA256 verification for 300 targeted files (device token), got ${hmacCalls}`);

      // 3. Request with invalid/tampered token memoizes null so HMAC still runs at most once per check path
      hmacCalls = 0;
      const invalidReq = {
        headers: {
          cookie: 'airbridge_session=tampered.signature',
          'x-airbridge-simulated-peer': 'true',
        },
        socket: { remoteAddress: '10.0.0.44' },
      };
      for (let i = 0; i < 300; i++) {
        const res = isClientPermittedForFile(invalidReq, stateStore, `hmac_folder/file_${i}.txt`);
        assert.equal(res.permitted, false);
      }
      assert.equal(hmacCalls, 1, `Expected at most 1 HMAC-SHA256 verification for invalid session token across 300 checks, got ${hmacCalls}`);
    } finally {
      crypto.createHmac = origCreateHmac;
      for (let i = 0; i < 300; i++) {
        stateStore.removeTargetedFile(`hmac_folder/file_${i}.txt`);
      }
    }
  });
});
