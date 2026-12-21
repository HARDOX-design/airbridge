const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

function verifyStoredZipBuffer(zipBuf, folderDir) {
  assert.ok(zipBuf.length >= 22, 'ZIP buffer too small for EOCD');
  const eocdOffset = zipBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0, 'Missing EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(
      zipBuf.readUInt32LE(cursor),
      0x02014b50,
      'Invalid central directory signature',
    );
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString('utf8');
    assert.equal(
      zipBuf.readUInt32LE(localOffset),
      0x04034b50,
      'Invalid local file header signature',
    );
    const lfhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = zipBuf.subarray(dataStart, dataStart + compSize);
    assert.equal(compSize, uncompSize);
    const expected = fs.readFileSync(path.join(folderDir, path.basename(name)));
    assert.equal(
      data.equals(expected),
      true,
      `Expected ZIP payload for ${name} to match disk file`,
    );
    names.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-shared-catalog-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const {
  buildTargetedTopLevelSet,
  CATALOG_SCAN_CONCURRENCY,
} = require('../routes/files');
const { normalizeTargetedFileKey } = require('../lib/stateStore');
const {
  issueSession,
  issueDeviceToken,
  extractVerifiedSession,
  getClientDeviceId,
  isClientPermittedForFile,
} = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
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
      fs.writeFileSync(
        path.join(folderPath, 'alice_secret.txt'),
        'secret-for-alice',
      );
      fs.writeFileSync(path.join(folderPath, 'expiring.txt'), 'expires-soon');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'root_secret.txt'),
        'root-only-alice',
      );

      stateStore.setTargetedFile('catalog_shared/alice_secret.txt', {
        recipientIds: ['peer_alice'],
      });
      stateStore.setTargetedFile('catalog_shared/expiring.txt', {
        recipientIds: ['peer_bob'],
        expiresAt: Date.now() + 60_000,
        maxDownloads: 1,
        downloadCount: 0,
      });
      stateStore.setTargetedFile('root_secret.txt', {
        recipientIds: ['peer_alice'],
      });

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

      assert.equal(
        bobData.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        2,
      );
      assert.equal(
        bob2Data.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        2,
      );
      assert.equal(
        charlieData.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        2,
      );
      assert.equal(
        alice2Data.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        2,
      );
      assert.equal(
        hostData.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        3,
      );
      assert.equal(
        bobData.files.some((f) => f.name === 'root_secret.txt'),
        false,
      );
      assert.equal(
        aliceData.files.some((f) => f.name === 'root_secret.txt'),
        true,
      );
      assert.equal(
        hostData.files.some((f) => f.name === 'root_secret.txt'),
        true,
      );

      const rootReaddirs = readdirCalls.filter(
        (p) => p === path.resolve(UPLOADS_DIR),
      ).length;
      const folderReaddirs = readdirCalls.filter(
        (p) => p === path.resolve(folderPath),
      ).length;
      assert.equal(
        rootReaddirs,
        1,
        `Expected 1 coalesced root readdir, got ${rootReaddirs}`,
      );
      assert.equal(
        folderReaddirs,
        1,
        `Expected 1 coalesced folder readdir, got ${folderReaddirs}`,
      );
      assert.equal(
        syncCalls,
        0,
        'Must not invoke fs.readdirSync or fs.lstatSync',
      );

      // 2. Subsequent warm requests hit cachedFilesList with ZERO disk I/O
      readdirCalls.length = 0;
      lstatCalls.length = 0;

      const warmBob = await fetch(`${baseUrl}/api/files`, {
        headers: peerHeaders('peer_bob'),
      }).then((r) => r.json());
      assert.equal(
        warmBob.files.find((f) => f.name === 'catalog_shared')?.fileCount,
        2,
      );
      assert.equal(
        readdirCalls.length,
        0,
        'Warm peer GET /api/files must not call fs.promises.readdir',
      );
      assert.equal(
        lstatCalls.length,
        0,
        'Warm peer GET /api/files must not call fs.promises.lstat',
      );

      // 3. Live expiration / download exhaustion takes effect immediately even on warm cache hits
      const expMeta = stateStore.getTargetedFile('catalog_shared/expiring.txt');
      expMeta.expiresAt = Date.now() - 1000;

      const afterExpireBob = await fetch(`${baseUrl}/api/files`, {
        headers: peerHeaders('peer_bob'),
      }).then((r) => r.json());
      assert.equal(
        afterExpireBob.files.find((f) => f.name === 'catalog_shared')
          ?.fileCount,
        1,
      );
      assert.equal(
        readdirCalls.length,
        0,
        'Live permission check on warm hit must not re-walk disk',
      );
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
        fs.writeFileSync(
          path.join(folderPath, `item_${i}.txt`),
          `payload-${i}-`.repeat(20),
        );
      }
      fs.writeFileSync(
        path.join(folderPath, 'only_alice.txt'),
        'classified-alice-payload',
      );

      const exclusiveFolder = path.join(UPLOADS_DIR, 'alice_only_folder');
      fs.mkdirSync(exclusiveFolder, { recursive: true });
      fs.writeFileSync(
        path.join(exclusiveFolder, 'private.txt'),
        'private-content',
      );

      stateStore.setTargetedFile('targeted_range_zip/only_alice.txt', {
        recipientIds: ['peer_alice'],
      });
      stateStore.setTargetedFile('alice_only_folder/private.txt', {
        recipientIds: ['peer_alice'],
      });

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
        if (resolved === path.resolve(folderPath))
          folderReaddirs.push(resolved);
        if (resolved === path.resolve(UPLOADS_DIR)) rootReaddirs.push(resolved);
        return origReaddir.call(this, targetPath, ...args);
      };

      // 1. Targeted peer HEAD + 6 parallel byte-range GETs on /api/download-folder/targeted_range_zip
      const bobHdrs = peerHeaders('peer_bob');
      const headRes = await fetch(
        `${baseUrl}/api/download-folder/targeted_range_zip?compress=0`,
        {
          method: 'HEAD',
          headers: bobHdrs,
        },
      );
      assert.equal(headRes.status, 200);
      const totalLen = Number(headRes.headers.get('content-length'));
      assert.ok(totalLen > 0);

      const sliceSize = Math.ceil(totalLen / 6);
      const parts = await Promise.all(
        Array.from({ length: 6 }, (_, i) => {
          const start = i * sliceSize;
          const end = Math.min(totalLen - 1, start + sliceSize - 1);
          return fetch(
            `${baseUrl}/api/download-folder/targeted_range_zip?compress=0`,
            {
              headers: { ...bobHdrs, Range: `bytes=${start}-${end}` },
            },
          ).then(async (r) => {
            assert.equal(r.status, 206);
            return Buffer.from(await r.arrayBuffer());
          });
        }),
      );
      const bobZip = Buffer.concat(parts);
      assert.equal(bobZip.length, totalLen);
      assert.equal(
        bobZip.includes(Buffer.from('classified-alice-payload')),
        false,
      );
      assert.equal(
        folderReaddirs.length,
        1,
        `Expected 1 folder readdir across HEAD + 6 targeted range channels, got ${folderReaddirs.length}`,
      );

      const zipNames = verifyStoredZipBuffer(bobZip, folderPath);
      assert.equal(zipNames.length, 12);
      assert.equal(
        zipNames.some((n) => n.includes('only_alice.txt')),
        false,
      );

      // 2. Targeted peer GET /api/folder-manifest/targeted_range_zip reuses the warm folder catalog (0 extra walks!)
      const manifestRes = await fetch(
        `${baseUrl}/api/folder-manifest/targeted_range_zip`,
        {
          headers: bobHdrs,
        },
      );
      assert.equal(manifestRes.status, 200);
      const manifestData = await manifestRes.json();
      assert.equal(manifestData.files.length, 12);
      assert.equal(
        manifestData.files.some((f) =>
          f.relativePath.includes('only_alice.txt'),
        ),
        false,
      );
      assert.equal(
        folderReaddirs.length,
        1,
        'Warm /api/folder-manifest/* must reuse cached folder catalog',
      );

      // 3. Targeted peer GET /api/folder-manifest/alice_only_folder returns 403 when all files are excluded
      const forbiddenManifest = await fetch(
        `${baseUrl}/api/folder-manifest/alice_only_folder`,
        {
          headers: bobHdrs,
        },
      );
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
        }),
      );
      const rootZip = Buffer.concat(rootParts);
      assert.equal(rootZip.length, rootLen);
      assert.equal(
        rootZip.includes(Buffer.from('classified-alice-payload')),
        false,
      );
      assert.equal(rootZip.includes(Buffer.from('private-content')), false);

      const rootManifest = await fetch(`${baseUrl}/api/folder-manifest`, {
        headers: bobHdrs,
      });
      assert.equal(rootManifest.status, 200);
      const rootManifestData = await rootManifest.json();
      assert.equal(
        rootManifestData.files.some((f) =>
          f.relativePath.includes('only_alice.txt'),
        ),
        false,
      );
      assert.equal(
        rootManifestData.files.some((f) =>
          f.relativePath.includes('private.txt'),
        ),
        false,
      );
      assert.equal(
        rootReaddirs.length,
        1,
        `Expected 1 root readdir across /download-zip HEAD + 4 ranges + /folder-manifest, got ${rootReaddirs.length}`,
      );
      assert.equal(
        syncCalls,
        0,
        'Must not invoke fs.readdirSync or fs.lstatSync',
      );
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
        stateStore.setTargetedFile(`hmac_folder/file_${i}.txt`, {
          recipientIds: ['peer_hmac_alice'],
        });
      }

      // 1. Request authenticated with a signed session cookie
      const sessionToken = origCreateHmac
        ? (() => {
            const before = hmacCalls;
            const tok = issueSession('10.0.0.42', 'peer_hmac_alice');
            hmacCalls = before; // Do not count token issuance
            return tok;
          })()
        : '';

      const sessionReq = {
        headers: {
          cookie: `airbridge_session=${encodeURIComponent(sessionToken)}`,
          'x-airbridge-simulated-peer': 'true',
        },
        socket: { remoteAddress: '10.0.0.42' },
      };

      for (let i = 0; i < 300; i++) {
        const res = isClientPermittedForFile(
          sessionReq,
          stateStore,
          `hmac_folder/file_${i}.txt`,
        );
        assert.equal(res.permitted, true);
      }
      assert.equal(
        extractVerifiedSession(sessionReq)?.deviceId,
        'peer_hmac_alice',
      );
      assert.equal(getClientDeviceId(sessionReq), 'peer_hmac_alice');
      assert.equal(
        hmacCalls,
        1,
        `Expected exactly 1 HMAC-SHA256 verification for 300 targeted files (session cookie), got ${hmacCalls}`,
      );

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
        const res = isClientPermittedForFile(
          deviceReq,
          stateStore,
          `hmac_folder/file_${i}.txt`,
        );
        assert.equal(res.permitted, false);
      }
      assert.equal(getClientDeviceId(deviceReq), 'peer_hmac_bob');
      assert.equal(
        hmacCalls,
        1,
        `Expected exactly 1 HMAC-SHA256 verification for 300 targeted files (device token), got ${hmacCalls}`,
      );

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
        const res = isClientPermittedForFile(
          invalidReq,
          stateStore,
          `hmac_folder/file_${i}.txt`,
        );
        assert.equal(res.permitted, false);
      }
      assert.equal(
        hmacCalls,
        1,
        `Expected at most 1 HMAC-SHA256 verification for invalid session token across 300 checks, got ${hmacCalls}`,
      );
    } finally {
      crypto.createHmac = origCreateHmac;
      for (let i = 0; i < 300; i++) {
        stateStore.removeTargetedFile(`hmac_folder/file_${i}.txt`);
      }
    }
  });

  it('builds top-level targeted folder set with exact matches, nested paths, prefix boundaries, invalid keys, and Unicode NFC folding', () => {
    const targeted = new Map([
      ['exact_folder', { recipientIds: ['peer_alice'] }],
      ['nested_dir/sub/secret.txt', { recipientIds: ['peer_alice'] }],
      ['folder2/item.txt', { recipientIds: ['peer_alice'] }],
      ['root_file.txt', { recipientIds: ['peer_alice'] }],
      ['/leading_slash/file.txt', { recipientIds: ['peer_alice'] }],
      ['win_dir\\sub\\file.txt', { recipientIds: ['peer_alice'] }],
      ['MixedCase/file.txt', { recipientIds: ['peer_alice'] }],
      ['', { recipientIds: ['peer_alice'] }],
      ['/', { recipientIds: ['peer_alice'] }],
      ['.', { recipientIds: ['peer_alice'] }],
      ['..', { recipientIds: ['peer_alice'] }],
      ['../escape/file.txt', { recipientIds: ['peer_alice'] }],
    ]);

    const sensitiveSet = buildTargetedTopLevelSet(targeted, (k) =>
      normalizeTargetedFileKey(k, { caseInsensitive: false }),
    );
    assert.equal(sensitiveSet.has('exact_folder'), true);
    assert.equal(sensitiveSet.has('nested_dir'), true);
    assert.equal(sensitiveSet.has('folder2'), true);
    assert.equal(sensitiveSet.has('folder'), false);
    assert.equal(sensitiveSet.has('root_file.txt'), true);
    assert.equal(sensitiveSet.has('leading_slash'), true);
    assert.equal(sensitiveSet.has('win_dir'), true);
    assert.equal(sensitiveSet.has('MixedCase'), true);
    assert.equal(sensitiveSet.has('mixedcase'), false);
    assert.equal(sensitiveSet.has(''), false);
    assert.equal(sensitiveSet.has('..'), false);
    assert.equal(sensitiveSet.has('escape'), false);
    assert.equal(sensitiveSet.has('sub'), false);

    // Case-insensitive + Unicode NFC/NFD folding
    const unicodeTargeted = new Map([
      ['Cafe\u0301/secret.txt', { recipientIds: ['peer_alice'] }],
      ['EXACT_DIR', { recipientIds: ['peer_alice'] }],
    ]);
    const insensitiveSet = buildTargetedTopLevelSet(unicodeTargeted, (k) =>
      normalizeTargetedFileKey(k, { caseInsensitive: true }),
    );
    const nfcLookup = normalizeTargetedFileKey('CAF\u00c9', {
      caseInsensitive: true,
    });
    assert.equal(insensitiveSet.has(nfcLookup), true);
    assert.equal(insensitiveSet.has('exact_dir'), true);
    assert.equal(insensitiveSet.has('caf\u00e9'), true);

    // Empty / null maps return an empty Set
    assert.equal(buildTargetedTopLevelSet(null).size, 0);
    assert.equal(buildTargetedTopLevelSet(new Map()).size, 0);
  });

  it('filters peer GET /api/files accurately for exact folder matches, nested files, similar prefix names, and case-insensitive Unicode NFC folders', async () => {
    const { server, baseUrl } = await createServer();
    const origCaseInsensitive = stateStore.caseInsensitive;
    const createdDirs = [];
    const targetedKeys = [];

    try {
      stateStore.caseInsensitive = true;

      const folderDir = path.join(UPLOADS_DIR, 'folder');
      const folder2Dir = path.join(UPLOADS_DIR, 'folder2');
      const nestedDir = path.join(UPLOADS_DIR, 'nested_root', 'sub', 'deep');
      const exactDir = path.join(UPLOADS_DIR, 'exact_match_dir');
      const unicodeDir = path.join(UPLOADS_DIR, 'caf\u00e9_nfc');

      for (const dir of [
        folderDir,
        folder2Dir,
        nestedDir,
        exactDir,
        unicodeDir,
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      createdDirs.push(
        folderDir,
        folder2Dir,
        path.join(UPLOADS_DIR, 'nested_root'),
        exactDir,
        unicodeDir,
      );

      fs.writeFileSync(path.join(folderDir, 'public.txt'), 'folder-public');
      fs.writeFileSync(path.join(folder2Dir, 'public.txt'), 'folder2-public');
      fs.writeFileSync(path.join(folder2Dir, 'secret.txt'), 'folder2-alice');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'nested_root', 'public.txt'),
        'nested-public',
      );
      fs.writeFileSync(path.join(nestedDir, 'secret.txt'), 'nested-alice');
      fs.writeFileSync(path.join(exactDir, 'public.txt'), 'exact-public');
      fs.writeFileSync(path.join(unicodeDir, 'public.txt'), 'unicode-public');
      fs.writeFileSync(path.join(unicodeDir, 'secret.txt'), 'unicode-alice');

      const rules = [
        ['folder2/secret.txt', { recipientIds: ['peer_alice'] }],
        ['nested_root/sub/deep/secret.txt', { recipientIds: ['peer_alice'] }],
        ['exact_match_dir', { recipientIds: ['peer_alice'] }],
        ['Cafe\u0301_NFC/secret.txt', { recipientIds: ['peer_alice'] }],
      ];
      for (const [k, meta] of rules) {
        stateStore.setTargetedFile(k, meta);
        targetedKeys.push(k);
      }

      // Invalidate catalog cache so newly created dirs are scanned with caseInsensitive=true
      fs.writeFileSync(path.join(UPLOADS_DIR, 'kick_prefix_cache.txt'), 'kick');
      const kickRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'kick_prefix_cache.txt' }),
      });
      assert.equal(kickRes.status, 200);

      const bobData = await fetch(`${baseUrl}/api/files`, {
        headers: peerHeaders('peer_bob'),
      }).then((r) => r.json());
      const aliceData = await fetch(`${baseUrl}/api/files`, {
        headers: peerHeaders('peer_alice'),
      }).then((r) => r.json());

      // Similar prefix: targeting folder2/* must not affect folder
      assert.equal(
        bobData.files.find((f) => f.name === 'folder')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'folder')?.fileCount,
        1,
      );
      assert.equal(
        bobData.files.find((f) => f.name === 'folder2')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'folder2')?.fileCount,
        2,
      );

      // Nested targeted file inside nested_root/sub/deep/secret.txt
      assert.equal(
        bobData.files.find((f) => f.name === 'nested_root')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'nested_root')?.fileCount,
        2,
      );

      // Exact folder key match without '/' still keeps public entries inside exact_match_dir visible
      assert.equal(
        bobData.files.find((f) => f.name === 'exact_match_dir')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'exact_match_dir')?.fileCount,
        1,
      );

      // Case-insensitive Unicode NFD targeted key matches NFC folder on disk
      assert.equal(
        bobData.files.find((f) => f.name === 'caf\u00e9_nfc')?.fileCount,
        1,
      );
      assert.equal(
        aliceData.files.find((f) => f.name === 'caf\u00e9_nfc')?.fileCount,
        2,
      );
    } finally {
      for (const k of targetedKeys) {
        stateStore.removeTargetedFile(k);
      }
      stateStore.caseInsensitive = origCaseInsensitive;
      for (const dir of createdDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
      await new Promise((r) => server.close(r));
    }
  });

  it('keeps warm peer GET /api/files latency low with 500 folders and 500 targeted files', async () => {
    const { server, baseUrl } = await createServer();
    const origCaseInsensitive = stateStore.caseInsensitive;
    const folderCount = 500;
    const targetedCount = 500;
    const createdDirs = [];
    const targetedKeys = [];

    try {
      for (let i = 0; i < folderCount; i++) {
        const dirName = `perf_dir_${String(i).padStart(3, '0')}`;
        const dirPath = path.join(UPLOADS_DIR, dirName);
        fs.mkdirSync(dirPath, { recursive: true });
        fs.writeFileSync(path.join(dirPath, 'public.txt'), 'ok');
        createdDirs.push(dirPath);
      }

      const targetedDir = path.join(UPLOADS_DIR, 'perf_targeted_dir');
      fs.mkdirSync(targetedDir, { recursive: true });
      fs.writeFileSync(path.join(targetedDir, 'public.txt'), 'public');
      fs.writeFileSync(path.join(targetedDir, 'secret_0.txt'), 'secret');
      createdDirs.push(targetedDir);

      for (let i = 0; i < targetedCount; i++) {
        const key = `perf_targeted_dir/secret_${i}.txt`;
        stateStore.setTargetedFile(key, { recipientIds: ['peer_alice'] });
        targetedKeys.push(key);
      }

      // Invalidate cache so all 501 folders are scanned into cachedFilesList
      fs.writeFileSync(path.join(UPLOADS_DIR, 'kick_perf_cache.txt'), 'kick');
      const kickRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'kick_perf_cache.txt' }),
      });
      assert.equal(kickRes.status, 200);

      const bobHdrs = peerHeaders('peer_bob');
      const aliceHdrs = peerHeaders('peer_alice');

      // Warm up cachedFilesList
      const warmBob = await fetch(`${baseUrl}/api/files`, {
        headers: bobHdrs,
      }).then((r) => r.json());
      const warmAlice = await fetch(`${baseUrl}/api/files`, {
        headers: aliceHdrs,
      }).then((r) => r.json());
      assert.equal(
        warmBob.files.find((f) => f.name === 'perf_targeted_dir')?.fileCount,
        1,
      );
      assert.equal(
        warmAlice.files.find((f) => f.name === 'perf_targeted_dir')?.fileCount,
        2,
      );
      assert.equal(
        warmBob.files.find((f) => f.name === 'perf_dir_000')?.fileCount,
        1,
      );

      // Measure warm peer GET /api/files latency under both caseInsensitive modes
      for (const caseInsensitive of [false, true]) {
        stateStore.caseInsensitive = caseInsensitive;
        const durations = [];
        for (let i = 0; i < 7; i++) {
          const t0 = performance.now();
          const res = await fetch(`${baseUrl}/api/files`, { headers: bobHdrs });
          assert.equal(res.status, 200);
          await res.json();
          durations.push(performance.now() - t0);
        }
        durations.sort((a, b) => a - b);
        const medianMs = durations[Math.floor(durations.length / 2)];
        assert.ok(
          medianMs < 50,
          `Expected warm peer GET /api/files median latency < 50ms (caseInsensitive=${caseInsensitive}), got ${medianMs.toFixed(2)}ms`,
        );
      }
    } finally {
      stateStore.caseInsensitive = origCaseInsensitive;
      for (const key of targetedKeys) {
        stateStore.removeTargetedFile(key);
      }
      for (const dir of createdDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
      await new Promise((r) => server.close(r));
    }
  });

  it('bounds top-level catalog scan concurrency, skips dotfiles/symlinks/lstat errors, and sorts by modifiedAt descending', async () => {
    const { server, baseUrl } = await createServer();
    const origLstat = fs.promises.lstat;
    const createdPaths = [];
    const folderCount = CATALOG_SCAN_CONCURRENCY * 2 + 4; // 20 folders (> CATALOG_SCAN_CONCURRENCY)

    try {
      const baseTimeSec = Math.floor(Date.now() / 1000) + 100;
      const expectedOrderedNames = [];

      // Seed top-level folders with distinct descending mtimes
      for (let i = 0; i < folderCount; i++) {
        const dirName = `bounded_dir_${String(i).padStart(2, '0')}`;
        const dirPath = path.join(UPLOADS_DIR, dirName);
        fs.mkdirSync(dirPath, { recursive: true });
        fs.writeFileSync(path.join(dirPath, 'payload.txt'), `dir-payload-${i}`);
        const ts = baseTimeSec + (i + 1) * 10;
        fs.utimesSync(dirPath, ts, ts);
        createdPaths.push(dirPath);
        expectedOrderedNames.push({ name: dirName, ts });
      }

      // Seed two regular files with distinct mtimes (one newest, one oldest among seeded entries)
      const newestFilePath = path.join(UPLOADS_DIR, 'bounded_newest.txt');
      fs.writeFileSync(newestFilePath, 'newest-content');
      const newestTs = baseTimeSec + (folderCount + 5) * 10;
      fs.utimesSync(newestFilePath, newestTs, newestTs);
      createdPaths.push(newestFilePath);
      expectedOrderedNames.push({ name: 'bounded_newest.txt', ts: newestTs });

      const oldestFilePath = path.join(UPLOADS_DIR, 'bounded_oldest.txt');
      fs.writeFileSync(oldestFilePath, 'oldest-content');
      const oldestTs = baseTimeSec + 1;
      fs.utimesSync(oldestFilePath, oldestTs, oldestTs);
      createdPaths.push(oldestFilePath);
      expectedOrderedNames.push({ name: 'bounded_oldest.txt', ts: oldestTs });

      // Seed dotfiles, symlink, and an entry that will fail lstat transiently
      const hiddenFilePath = path.join(UPLOADS_DIR, '.hidden_catalog_file');
      fs.writeFileSync(hiddenFilePath, 'secret-dotfile');
      createdPaths.push(hiddenFilePath);

      const hiddenDirPath = path.join(UPLOADS_DIR, '.hidden_catalog_dir');
      fs.mkdirSync(hiddenDirPath, { recursive: true });
      fs.writeFileSync(path.join(hiddenDirPath, 'inside.txt'), 'hidden');
      createdPaths.push(hiddenDirPath);

      const symlinkPath = path.join(UPLOADS_DIR, 'bounded_symlink.txt');
      fs.symlinkSync(newestFilePath, symlinkPath);
      createdPaths.push(symlinkPath);

      const transientErrPath = path.join(
        UPLOADS_DIR,
        'bounded_transient_error.txt',
      );
      fs.writeFileSync(transientErrPath, 'vanishing');
      createdPaths.push(transientErrPath);

      // Invalidate catalog cache so GET /api/files performs a cold scan
      const kickPath = path.join(UPLOADS_DIR, 'kick_bounded_cache.txt');
      fs.writeFileSync(kickPath, 'kick');
      const kickRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'kick_bounded_cache.txt' }),
      });
      assert.equal(kickRes.status, 200);

      const resolvedUploadsDir = path.resolve(UPLOADS_DIR);
      let activeTopLevel = 0;
      let peakTopLevel = 0;
      let transientErrorTriggered = false;

      fs.promises.lstat = async function (targetPath, ...args) {
        const resolved = path.resolve(String(targetPath));
        const isTopLevel = path.dirname(resolved) === resolvedUploadsDir;
        if (!isTopLevel) {
          return origLstat.call(this, targetPath, ...args);
        }

        activeTopLevel += 1;
        if (activeTopLevel > peakTopLevel) {
          peakTopLevel = activeTopLevel;
        }
        try {
          await new Promise((r) => setTimeout(r, 15));
          if (path.basename(resolved) === 'bounded_transient_error.txt') {
            transientErrorTriggered = true;
            const err = new Error('ENOENT: simulated transient lstat failure');
            err.code = 'ENOENT';
            throw err;
          }
          return await origLstat.call(this, targetPath, ...args);
        } finally {
          activeTopLevel -= 1;
        }
      };

      const res = await fetch(`${baseUrl}/api/files`);
      assert.equal(res.status, 200);
      const data = await res.json();

      assert.equal(
        transientErrorTriggered,
        true,
        'Expected transient lstat error path to be exercised',
      );
      assert.ok(
        peakTopLevel > 1,
        `Expected concurrent top-level scans (> 1), got peak ${peakTopLevel}`,
      );
      assert.ok(
        peakTopLevel <= CATALOG_SCAN_CONCURRENCY,
        `Expected peak top-level scan concurrency <= ${CATALOG_SCAN_CONCURRENCY}, got ${peakTopLevel}`,
      );

      const names = data.files.map((f) => f.name);
      assert.equal(
        names.includes('.hidden_catalog_file'),
        false,
        'Dotfile must be skipped',
      );
      assert.equal(
        names.includes('.hidden_catalog_dir'),
        false,
        'Hidden directory must be skipped',
      );
      assert.equal(
        names.includes('bounded_symlink.txt'),
        false,
        'Symlink must be skipped',
      );
      assert.equal(
        names.includes('bounded_transient_error.txt'),
        false,
        'Entry with transient lstat error must be skipped',
      );

      // Verify all seeded valid entries are present with expected metadata
      for (let i = 0; i < folderCount; i++) {
        const dirName = `bounded_dir_${String(i).padStart(2, '0')}`;
        const entry = data.files.find((f) => f.name === dirName);
        assert.ok(entry, `Expected folder ${dirName} in catalog`);
        assert.equal(entry.isDirectory, true);
        assert.equal(entry.fileCount, 1);
      }
      const newestEntry = data.files.find(
        (f) => f.name === 'bounded_newest.txt',
      );
      assert.ok(newestEntry);
      assert.equal(newestEntry.isDirectory, false);
      assert.equal(newestEntry.size, Buffer.byteLength('newest-content'));

      // Verify descending modifiedAt sort order across the entire response
      for (let i = 1; i < data.files.length; i++) {
        assert.ok(
          data.files[i - 1].modifiedAt >= data.files[i].modifiedAt,
          `Expected files sorted by modifiedAt descending at index ${i}: ${data.files[i - 1].name} (${data.files[i - 1].modifiedAt}) < ${data.files[i].name} (${data.files[i].modifiedAt})`,
        );
      }

      // Verify relative order of our explicitly timestamped entries
      expectedOrderedNames.sort((a, b) => b.ts - a.ts);
      const seededNamesInResponse = data.files
        .map((f) => f.name)
        .filter((name) => name.startsWith('bounded_'));
      assert.deepEqual(
        seededNamesInResponse,
        expectedOrderedNames.map((e) => e.name),
      );
    } finally {
      fs.promises.lstat = origLstat;
      for (const p of createdPaths) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
        } catch {}
      }
      await new Promise((r) => server.close(r));
    }
  });
});
