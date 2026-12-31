const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-share-links-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  app,
  server: mainServer,
  stateStore,
  BOOT_HOST_SECRET,
} = require('../index');
const { WebSocket } = require('ws');
const {
  MAX_ACTIVE_LINKS,
  MAX_ACTIVE_LINKS_PER_CLIENT,
  MAX_SSE_PER_IP,
  clearShareLinks,
  createShareLink,
  getShareLinkById,
  invalidateShareLinksForPath,
  normalizeCanonicalRelPath,
} = require('../security/shareLinks');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const { issueDownloadToken } = require('../security/session');
const {
  issueDeviceToken,
  getSecurityEvents,
  clearSecurityEvents,
} = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Scoped Share-via-Link Tokens & Minimal Download API', () => {
  let server;
  let baseUrl = '';

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    clearSecurityEvents();
    resetPinAttempts('127.0.0.1');
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  async function withServer(fn) {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('creates, lists, downloads a scoped file without minting an office_user session, and blocks room routes', async () => {
    await withServer(async (url) => {
      const sampleContent =
        'AirBridge Q4 Roadmap confidential single-file share';
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Q4-Roadmap.pdf'), sampleContent);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Other-Secret.txt'),
        'Do not expose',
      );

      // Unauthenticated peer cannot create or list share links
      const unauthCreate = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ path: 'Q4-Roadmap.pdf' }),
      });
      assert.equal(unauthCreate.status, 401);

      const unauthList = await fetch(`${url}/api/share-links`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(unauthList.status, 401);

      // Host creates a scoped share link
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Q4-Roadmap.pdf',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.id);
      assert.ok(created.token);
      assert.equal(created.sharePath, `/s/${created.token}`);
      assert.equal(created.name, 'Q4-Roadmap.pdf');
      assert.equal(created.isDirectory, false);
      assert.equal(created.requirePin, false);

      // List active share links as host
      const listRes = await fetch(
        `${url}/api/share-links?path=Q4-Roadmap.pdf`,
        {
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.equal(listed.links.length, 1);
      assert.equal(listed.links[0].id, created.id);

      // Guest (simulated unauthenticated peer) fetches metadata
      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.headers.get('set-cookie'), null);
      const meta = await metaRes.json();
      assert.equal(meta.name, 'Q4-Roadmap.pdf');
      assert.equal(meta.size, Buffer.byteLength(sampleContent));
      assert.equal(meta.isDirectory, false);
      assert.equal(meta.requirePin, false);
      assert.equal(meta.verified, true);
      assert.equal(meta.path, undefined);

      // Guest downloads the shared file
      const dlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(dlRes.status, 200);
      const setCookie = dlRes.headers.get('set-cookie') || '';
      assert.ok(
        !setCookie.includes('airbridge_session'),
        'Share link must never mint airbridge_session cookie',
      );
      assert.equal(await dlRes.text(), sampleContent);

      // Guest still cannot access room endpoints
      for (const route of ['/api/files', '/api/chat', '/api/clipboard']) {
        const roomRes = await fetch(`${url}${route}`, {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        });
        assert.equal(
          roomRes.status,
          401,
          `Expected 401 on ${route} for unauthenticated guest`,
        );
      }

      // Tampered token signature is rejected with 404
      const tamperedToken = `${created.id}.tamperedSignature00`;
      const tamperedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(tamperedToken)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(tamperedRes.status, 404);
    });
  });

  it('streams a shared folder as a ZIP archive without exposing sibling vault files', async () => {
    await withServer(async (url) => {
      const folderDir = path.join(UPLOADS_DIR, 'Design-Assets');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'logo.txt'), 'logo-svg-data');
      fs.writeFileSync(path.join(folderDir, 'tokens.json'), '{"color":"blue"}');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Private-Sibling.txt'),
        'SECRET_SIBLING_CONTENT',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'Design-Assets', expiresIn: '15m' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.isDirectory, true);
      assert.equal(created.fileCount, 2);

      const dlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get('content-type'), 'application/zip');
      const buf = Buffer.from(await dlRes.arrayBuffer());
      // ZIP local file header magic PK\x03\x04
      assert.equal(buf[0], 0x50);
      assert.equal(buf[1], 0x4b);
      const rawStr = buf.toString('latin1');
      assert.ok(rawStr.includes('Design-Assets/logo.txt'));
      assert.ok(rawStr.includes('Design-Assets/tokens.json'));
      assert.ok(!rawStr.includes('Private-Sibling.txt'));
    });
  });

  it('enforces 4-digit PIN protection, rejects dlToken bypass, and triggers per-IP lockout after 5 wrong attempts', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Pin-Protected.txt'),
        'pin-secret-body',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Pin-Protected.txt',
          expiresIn: '1h',
          requirePin: true,
          pin: '4829',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.requirePin, true);
      assert.equal(created.pin, '4829');

      // Download without PIN verification returns 401
      const blockedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(blockedRes.status, 401);

      // Room-wide dlToken must NOT bypass share link PIN
      const roomDlToken = issueDownloadToken('127.0.0.1', 'dev_test', true);
      const dlTokenAttempt = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?dlToken=${encodeURIComponent(roomDlToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(dlTokenAttempt.status, 401);

      // 4 wrong PIN attempts return 401 with decreasing remainingAttempts
      for (let i = 1; i <= 4; i++) {
        const wrongRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': 'true',
            },
            body: JSON.stringify({ pin: '0000' }),
          },
        );
        assert.equal(wrongRes.status, 401);
        const body = await wrongRes.json();
        assert.equal(body.verified, false);
        assert.equal(body.remainingAttempts, 5 - i);
      }

      // 5th wrong attempt triggers 429 IP lockout
      const fifthRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '0000' }),
        },
      );
      assert.equal(fifthRes.status, 429);
      const fifthBody = await fifthRes.json();
      assert.equal(fifthBody.locked, true);

      // Even correct PIN is blocked while locked
      const lockedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '4829' }),
        },
      );
      assert.equal(lockedRes.status, 429);

      // Resetting office scope must NOT unlock the share link; resetting share scope unlocks it
      resetPinAttempts('127.0.0.1');
      resetPinAttempts('127.0.0.1', `share:${created.id}`);
      const okVerify = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '4829' }),
        },
      );
      assert.equal(okVerify.status, 200);
      const verifyData = await okVerify.json();
      assert.equal(verifyData.verified, true);
      assert.ok(verifyData.accessToken);
      const verifyCookie = okVerify.headers.get('set-cookie') || '';
      assert.ok(
        !verifyCookie.includes('airbridge_session'),
        'PIN verify must never mint office_user session cookie',
      );

      // Download with scoped access token succeeds
      const okDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(verifyData.accessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(okDl.status, 200);
      assert.equal(await okDl.text(), 'pin-secret-body');
    });
  });

  it('groups parallel HTTP Range requests into one single-use download lease and blocks subsequent downloads', async () => {
    await withServer(async (url) => {
      const payload = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      fs.writeFileSync(path.join(UPLOADS_DIR, 'OneTime.bin'), payload);

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'OneTime.bin',
          expiresIn: '1h',
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // HEAD probe must not consume quota
      const headRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          method: 'HEAD',
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(headRes.status, 200);

      // Parallel non-overlapping Range requests count as 1 logical download
      const r1 = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=0-9',
          },
        },
      );
      assert.equal(r1.status, 206);
      assert.equal(await r1.text(), '0123456789');

      const r2 = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=10-35',
          },
        },
      );
      assert.equal(r2.status, 206);
      assert.equal(await r2.text(), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');

      // Overlapping re-download or full download is rejected with 410 Gone
      const r3 = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=0-9',
          },
        },
      );
      assert.equal(r3.status, 410);

      const fullRetry = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(fullRetry.status, 410);
    });
  });

  it('blocks access immediately on revocation, expiry, and vault file deletion/move', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'RevokeMe.txt'), 'revoke-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'ExpireMe.txt'), 'expire-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'DeleteMe.txt'), 'delete-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'MoveMe.txt'), 'move-test');

      // 1. Revocation
      const revCreate = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'RevokeMe.txt' }),
        })
      ).json();

      const delLinkRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(revCreate.id)}`,
        {
          method: 'DELETE',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(delLinkRes.status, 200);

      const revMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(revCreate.token)}/meta`,
      );
      assert.equal(revMeta.status, 410);
      const revDl = await fetch(
        `${url}/api/share/${encodeURIComponent(revCreate.token)}/download`,
      );
      assert.equal(revDl.status, 410);

      // 2. Expiry
      const expCreate = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'ExpireMe.txt' }),
        })
      ).json();
      const rec = getShareLinkById(expCreate.id);
      rec.expiresAt = Date.now() - 1000;

      const expMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(expCreate.token)}/meta`,
      );
      assert.equal(expMeta.status, 410);
      assert.equal((await expMeta.json()).status, 'expired');

      // 3. Vault file deletion invalidates share link immediately
      const delCreate = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'DeleteMe.txt' }),
        })
      ).json();

      const deleteFileRes = await fetch(`${url}/api/files/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ filename: 'DeleteMe.txt' }),
      });
      assert.equal(deleteFileRes.status, 200);

      const afterDeleteMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(delCreate.token)}/meta`,
      );
      assert.equal(afterDeleteMeta.status, 410);
      const afterDeleteDl = await fetch(
        `${url}/api/share/${encodeURIComponent(delCreate.token)}/download`,
      );
      assert.equal(afterDeleteDl.status, 410);

      // 4. Moving/renaming a shared file externally invalidates share link immediately
      const moveCreate = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'MoveMe.txt' }),
        })
      ).json();

      fs.renameSync(
        path.join(UPLOADS_DIR, 'MoveMe.txt'),
        path.join(UPLOADS_DIR, 'MovedElsewhere.txt'),
      );

      const afterMoveMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(moveCreate.token)}/meta`,
      );
      assert.equal(afterMoveMeta.status, 410);
      const afterMoveDl = await fetch(
        `${url}/api/share/${encodeURIComponent(moveCreate.token)}/download`,
      );
      assert.equal(afterMoveDl.status, 410);
    });
  });

  it('rejects path traversal and symlinks via isSafeVaultPath', async () => {
    await withServer(async (url) => {
      const outsideFile = path.join(TEST_ROOT_DIR, 'outside-secret.txt');
      fs.writeFileSync(outsideFile, 'outside-vault');
      const symlinkPath = path.join(UPLOADS_DIR, 'evil-link.txt');
      fs.symlinkSync(outsideFile, symlinkPath);

      const traversalRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: '../outside-secret.txt' }),
      });
      assert.equal(traversalRes.status, 403);

      const symlinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'evil-link.txt' }),
      });
      assert.equal(symlinkRes.status, 403);
    });
  });

  it('normalizes canonical relative paths in linear time without ReDoS', () => {
    assert.equal(normalizeCanonicalRelPath(''), '');
    assert.equal(normalizeCanonicalRelPath(null), '');
    assert.equal(normalizeCanonicalRelPath('///'), '');
    assert.equal(
      normalizeCanonicalRelPath('///folder\\sub///file.txt///'),
      'folder/sub///file.txt',
    );
    assert.equal(normalizeCanonicalRelPath('\\a\\b\\'), 'a/b');

    const longSlashes = `a${'/'.repeat(50000)}b`;
    const start = performance.now();
    assert.equal(
      normalizeCanonicalRelPath(`///${longSlashes}///`),
      longSlashes,
    );
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < 100,
      `Expected linear-time normalization, took ${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('prevents non-host peers from bypassing targeted folder, quota, and hidden-file rules via share links', async () => {
    await withServer(async (url) => {
      const mixedDir = path.join(UPLOADS_DIR, 'MixedTeamDir');
      fs.mkdirSync(mixedDir, { recursive: true });
      fs.writeFileSync(path.join(mixedDir, 'public.txt'), 'open-note');
      fs.writeFileSync(
        path.join(mixedDir, 'bobs-secret.txt'),
        'bob-only-secret',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'one-shot.txt'),
        'one-download-only',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, '.hidden-secret'),
        'dotfile-secret',
      );

      stateStore.setTargetedFile('MixedTeamDir/bobs-secret.txt', {
        recipientIds: ['dev_bob'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.setTargetedFile('one-shot.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.save();

      const aliceHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_alice'),
      };

      const folderBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ path: 'MixedTeamDir' }),
      });
      assert.equal(folderBypass.status, 403);

      const quotaBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ path: 'one-shot.txt', singleUse: false }),
      });
      assert.equal(quotaBypass.status, 403);

      const hiddenBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: '.hidden-secret' }),
      });
      assert.equal(hiddenBypass.status, 403);

      const bobAllowedFolder = path.join(UPLOADS_DIR, 'BobOwnedDir');
      fs.mkdirSync(bobAllowedFolder, { recursive: true });
      fs.writeFileSync(
        path.join(bobAllowedFolder, 'shareable.txt'),
        'ok-to-share',
      );
      stateStore.setTargetedFile('BobOwnedDir/shareable.txt', {
        recipientIds: ['dev_bob'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.save();

      const bobHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_bob'),
      };
      const bobFolderShare = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: bobHeaders,
        body: JSON.stringify({ path: 'BobOwnedDir' }),
      });
      assert.equal(bobFolderShare.status, 201);
    });
  });

  it('reuses dirStatsCache across POST /api/share-links and GET /api/share/:token/meta with zero warm readdir calls', async () => {
    await withServer(async (url) => {
      const folderPath = path.join(UPLOADS_DIR, 'WarmCachedFolder');
      const subDir = path.join(folderPath, 'nested');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'a.txt'), 'alpha-123');
      fs.writeFileSync(path.join(subDir, 'b.txt'), 'beta-45678');
      const expectedSize =
        Buffer.byteLength('alpha-123') + Buffer.byteLength('beta-45678');

      // Warm dirStatsCache via GET /api/files (vault listing)
      const listRes = await fetch(`${url}/api/files`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(listRes.status, 200);

      const originalReaddir = fs.promises.readdir;
      const readdirTargets = [];
      fs.promises.readdir = async function instrumentedReaddir(
        targetPath,
        ...args
      ) {
        readdirTargets.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      try {
        // Warm POST /api/share-links (modal open)
        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'WarmCachedFolder', expiresIn: '1h' }),
        });
        assert.equal(createRes.status, 201);
        const created = await createRes.json();
        assert.equal(created.fileCount, 2);
        assert.equal(created.size, expectedSize);

        // Warm POST /api/share-links again (toggling settings in modal)
        const updateRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'WarmCachedFolder',
            expiresIn: '24h',
            requirePin: true,
            pin: '1234',
          }),
        });
        assert.equal(updateRes.status, 201);
        const updated = await updateRes.json();
        assert.equal(updated.fileCount, 2);
        assert.equal(updated.size, expectedSize);

        // Warm GET /api/share/:token/meta
        const metaRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(metaRes.status, 200);
        const meta = await metaRes.json();
        assert.equal(meta.fileCount, 2);
        assert.equal(meta.size, expectedSize);

        const resolvedFolder = fs.realpathSync(folderPath);
        const folderWalks = readdirTargets.filter(
          (p) =>
            p === resolvedFolder || p.startsWith(resolvedFolder + path.sep),
        );
        assert.equal(
          folderWalks.length,
          0,
          `Expected 0 recursive readdir calls on warm dirStatsCache, got ${folderWalks.length}`,
        );
      } finally {
        fs.promises.readdir = originalReaddir;
      }
    });
  });

  it('performs at most one directory walk for cold non-host POST /api/share-links and zero walks when warm', async () => {
    await withServer(async (url) => {
      const folderPath = path.join(UPLOADS_DIR, 'NonHostSinglePassDir');
      const nestedPath = path.join(folderPath, 'sub');
      fs.mkdirSync(nestedPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'doc1.txt'), 'first-doc');
      fs.writeFileSync(path.join(nestedPath, 'doc2.txt'), 'second-doc-content');
      const expectedSize =
        Buffer.byteLength('first-doc') +
        Buffer.byteLength('second-doc-content');

      stateStore.setTargetedFile('NonHostSinglePassDir/doc1.txt', {
        recipientIds: ['dev_carol'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.save();

      const carolHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_carol'),
      };

      const originalReaddir = fs.promises.readdir;
      const readdirTargets = [];
      fs.promises.readdir = async function instrumentedReaddir(
        targetPath,
        ...args
      ) {
        readdirTargets.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      try {
        // Cold non-host POST must walk the directory tree exactly once (no double walk)
        const coldRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: carolHeaders,
          body: JSON.stringify({
            path: 'NonHostSinglePassDir',
            expiresIn: '1h',
          }),
        });
        assert.equal(coldRes.status, 201);
        const coldBody = await coldRes.json();
        assert.equal(coldBody.fileCount, 2);
        assert.equal(coldBody.size, expectedSize);

        const resolvedFolder = fs.realpathSync(folderPath);
        const resolvedNested = fs.realpathSync(nestedPath);
        const rootScans = readdirTargets.filter(
          (p) => p === resolvedFolder,
        ).length;
        const nestedScans = readdirTargets.filter(
          (p) => p === resolvedNested,
        ).length;
        assert.equal(
          rootScans,
          1,
          `Expected 1 root readdir on cold non-host POST, got ${rootScans}`,
        );
        assert.equal(
          nestedScans,
          1,
          `Expected 1 nested readdir on cold non-host POST, got ${nestedScans}`,
        );

        // Warm non-host POST must perform 0 walks
        readdirTargets.length = 0;
        const warmRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: carolHeaders,
          body: JSON.stringify({
            path: 'NonHostSinglePassDir',
            expiresIn: '24h',
            singleUse: true,
          }),
        });
        assert.equal(warmRes.status, 201);
        const warmBody = await warmRes.json();
        assert.equal(warmBody.fileCount, 2);
        assert.equal(warmBody.size, expectedSize);
        assert.equal(
          readdirTargets.filter(
            (p) =>
              p === resolvedFolder || p.startsWith(resolvedFolder + path.sep),
          ).length,
          0,
          'Expected 0 readdir calls on warm non-host POST',
        );
      } finally {
        fs.promises.readdir = originalReaddir;
      }
    });
  });

  it('deduplicates 10 concurrent cold GET /api/share/:token/meta calls via inflightDirStats and reflects files.js invalidation', async () => {
    await withServer(async (url) => {
      const folderPath = path.join(UPLOADS_DIR, 'ConcurrentMetaFolder');
      fs.mkdirSync(folderPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'f1.txt'), 'one-111');
      fs.writeFileSync(path.join(folderPath, 'f2.txt'), 'two-2222');
      fs.writeFileSync(path.join(folderPath, 'f3.txt'), 'three-33333');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'ConcurrentMetaFolder', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.fileCount, 3);

      // Delete one file via files.js API to invalidate dirStatsCache and make the next meta request cold
      const delRes = await fetch(`${url}/api/files/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ filename: 'ConcurrentMetaFolder/f3.txt' }),
      });
      assert.equal(delRes.status, 200);

      const expectedAfterDeleteSize =
        Buffer.byteLength('one-111') + Buffer.byteLength('two-2222');
      const originalReaddir = fs.promises.readdir;
      const readdirTargets = [];
      fs.promises.readdir = async function instrumentedReaddir(
        targetPath,
        ...args
      ) {
        readdirTargets.push(path.resolve(String(targetPath)));
        await new Promise((r) => setTimeout(r, 25));
        return originalReaddir.call(this, targetPath, ...args);
      };

      try {
        const responses = await Promise.all(
          Array.from({ length: 10 }, () =>
            fetch(
              `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
              {
                headers: { 'x-airbridge-simulated-peer': 'true' },
              },
            ),
          ),
        );

        for (const res of responses) {
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('cache-control'),
            'no-store, no-cache, must-revalidate, private',
          );
          const meta = await res.json();
          assert.equal(meta.fileCount, 2);
          assert.equal(meta.size, expectedAfterDeleteSize);
        }

        const resolvedFolder = fs.realpathSync(folderPath);
        const folderScans = readdirTargets.filter(
          (p) => p === resolvedFolder,
        ).length;
        assert.equal(
          folderScans,
          1,
          `Expected 1 deduplicated folder scan across 10 concurrent requests, got ${folderScans}`,
        );
      } finally {
        fs.promises.readdir = originalReaddir;
      }

      // Upload a new file into the shared folder through files.js to verify upload invalidation
      const form = new FormData();
      form.append('paths', JSON.stringify(['ConcurrentMetaFolder/f4.txt']));
      form.append(
        'files',
        new Blob(['four-444444'], { type: 'text/plain' }),
        'f4.txt',
      );
      const uploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: form,
      });
      assert.equal(uploadRes.status, 200);

      const afterUploadMetaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(afterUploadMetaRes.status, 200);
      const afterUploadMeta = await afterUploadMetaRes.json();
      assert.equal(afterUploadMeta.fileCount, 3);
      assert.equal(
        afterUploadMeta.size,
        expectedAfterDeleteSize + Buffer.byteLength('four-444444'),
      );
    });
  });

  it('excludes hidden files, Thumbs.db, .part files, and symlinks from shared folder stats', async () => {
    await withServer(async (url) => {
      const folderPath = path.join(UPLOADS_DIR, 'FilteredStatsFolder');
      fs.mkdirSync(folderPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'visible.txt'), 'visible-body');
      fs.writeFileSync(path.join(folderPath, '.hidden.txt'), 'hidden-body');
      fs.writeFileSync(path.join(folderPath, 'Thumbs.db'), 'thumbs-body');
      fs.writeFileSync(path.join(folderPath, 'upload.part'), 'partial-body');
      fs.writeFileSync(
        path.join(folderPath, '.staged.bin.123.part'),
        'dot-partial-body',
      );

      const outsideFile = path.join(
        TEST_ROOT_DIR,
        'outside-symlink-target.txt',
      );
      fs.writeFileSync(outsideFile, 'outside-secret-content');
      fs.symlinkSync(outsideFile, path.join(folderPath, 'linked-file.txt'));

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'FilteredStatsFolder', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.fileCount, 1);
      assert.equal(created.size, Buffer.byteLength('visible-body'));

      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.fileCount, 1);
      assert.equal(meta.size, Buffer.byteLength('visible-body'));
    });
  });

  it('creates multi-file send bundles, streams valid ZIPs, supports single-item downloads, and invalidates on any item deletion', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Deck.pdf'), 'deck-pdf-bytes');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Demo.mp4'), 'demo-video-bytes');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Notes.txt'), 'notes-text-bytes');
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Unrelated.txt'),
        'must-not-appear-in-zip',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'send',
          paths: ['Deck.pdf', 'Demo.mp4', 'Notes.txt'],
          expiresIn: '1h',
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.mode, 'send');
      assert.equal(created.isBundle, true);
      assert.equal(created.items.length, 3);
      assert.equal(created.autoAccept, true);

      // Guest fetches metadata
      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.mode, 'send');
      assert.equal(meta.isBundle, true);
      assert.equal(meta.items.length, 3);
      assert.equal(meta.items[0].name, 'Deck.pdf');
      assert.equal(meta.path, undefined);

      // Single-item download from bundle (?item=1)
      const singleRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?item=1`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(singleRes.status, 200);
      assert.equal(await singleRes.text(), 'demo-video-bytes');

      // Full bundle ZIP download
      const zipRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(zipRes.status, 200);
      assert.equal(zipRes.headers.get('content-type'), 'application/zip');
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      assert.equal(zipBuf[0], 0x50);
      assert.equal(zipBuf[1], 0x4b);
      const rawZip = zipBuf.toString('latin1');
      assert.ok(rawZip.includes('Deck.pdf'));
      assert.ok(rawZip.includes('Demo.mp4'));
      assert.ok(rawZip.includes('Notes.txt'));
      assert.ok(!rawZip.includes('Unrelated.txt'));

      // Deleting ANY item in the bundle invalidates the entire bundle link (HTTP 410)
      const delRes = await fetch(`${url}/api/files/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ filename: 'Notes.txt' }),
      });
      assert.equal(delRes.status, 200);

      const afterDeleteMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(afterDeleteMeta.status, 410);
      const afterDeleteDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(afterDeleteDl.status, 410);
    });
  });

  it('falls back to collectArchiveEntriesAsync when getDirectoryStatsAsync is not injected', async () => {
    const express = require('express');
    const {
      createShareLinksManagementRouter,
      createShareLinksPublicRouter,
    } = require('../routes/shareLinks');

    const fallbackFolder = path.join(UPLOADS_DIR, 'FallbackStatsFolder');
    fs.mkdirSync(path.join(fallbackFolder, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(fallbackFolder, 'one.txt'), 'hello');
    fs.writeFileSync(path.join(fallbackFolder, 'nested', 'two.txt'), 'world!');
    fs.writeFileSync(path.join(fallbackFolder, 'skip.part'), 'ignored');
    const expectedSize =
      Buffer.byteLength('hello') + Buffer.byteLength('world!');

    const fallbackApp = express();
    fallbackApp.use(express.json());
    fallbackApp.use(
      '/api/share-links',
      createShareLinksManagementRouter({ UPLOADS_DIR, stateStore }),
    );
    fallbackApp.use(
      '/api/share',
      createShareLinksPublicRouter({ UPLOADS_DIR }),
    );

    const fallbackServer = http.createServer(fallbackApp);
    await new Promise((resolve) =>
      fallbackServer.listen(0, '127.0.0.1', resolve),
    );
    const url = `http://127.0.0.1:${fallbackServer.address().port}`;
    try {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'FallbackStatsFolder', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.fileCount, 2);
      assert.equal(created.size, expectedSize);

      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.fileCount, 2);
      assert.equal(meta.size, expectedSize);
    } finally {
      await new Promise((resolve) => fallbackServer.close(resolve));
    }
  });

  it('isolates Room PIN lockout from Share-Link PIN verification in both directions and across share links', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Scope-A.txt'), 'scope-a-body');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Scope-B.txt'), 'scope-b-body');

      const hostHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
      };

      const createA = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          path: 'Scope-A.txt',
          expiresIn: '1h',
          requirePin: true,
          pin: '5678',
        }),
      });
      assert.equal(createA.status, 201);
      const linkA = await createA.json();

      const createB = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          path: 'Scope-B.txt',
          expiresIn: '1h',
          requirePin: true,
          pin: '9012',
        }),
      });
      assert.equal(createB.status, 201);
      const linkB = await createB.json();

      // Scenario 1: 4 failed Room PIN attempts + 1 valid Share-Link PIN verify -> 5th failed Room PIN returns 429
      for (let i = 1; i <= 4; i++) {
        const res = await fetch(`${url}/api/office/verify-pin`, {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ pin: '0000' }),
        });
        assert.equal(res.status, 401);
        const body = await res.json();
        assert.equal(body.remainingAttempts, 5 - i);
      }
      const validShareA = await fetch(
        `${url}/api/share/${encodeURIComponent(linkA.token)}/verify`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ pin: '5678' }),
        },
      );
      assert.equal(validShareA.status, 200);
      const fifthRoom = await fetch(`${url}/api/office/verify-pin`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ pin: '0000' }),
      });
      assert.equal(fifthRoom.status, 429);
      const fifthRoomBody = await fifthRoom.json();
      assert.equal(fifthRoomBody.locked, true);

      // Clear office lockout for Scenario 2
      resetPinAttempts('127.0.0.1', 'office');

      // Scenario 2: 4 failed Share-Link A PIN attempts + 1 valid Room PIN verify -> 5th failed Share-Link A returns 429
      for (let i = 1; i <= 4; i++) {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(linkA.token)}/verify`,
          {
            method: 'POST',
            headers: peerHeaders,
            body: JSON.stringify({ pin: '0000' }),
          },
        );
        assert.equal(res.status, 401);
        const body = await res.json();
        assert.equal(body.remainingAttempts, 5 - i);
      }
      const validRoom = await fetch(`${url}/api/office/verify-pin`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ pin: '7788' }),
      });
      assert.equal(validRoom.status, 200);
      const fifthShareA = await fetch(
        `${url}/api/share/${encodeURIComponent(linkA.token)}/verify`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ pin: '0000' }),
        },
      );
      assert.equal(fifthShareA.status, 429);
      const fifthShareABody = await fifthShareA.json();
      assert.equal(fifthShareABody.locked, true);

      // Reset Share-Link A so it can be verified validly in Scenario 3
      resetPinAttempts('127.0.0.1', `share:${linkA.id}`);

      // Scenario 3: 4 failed Share-Link B PIN attempts + 1 valid Share-Link A verify -> 5th failed Share-Link B returns 429
      for (let i = 1; i <= 4; i++) {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(linkB.token)}/verify`,
          {
            method: 'POST',
            headers: peerHeaders,
            body: JSON.stringify({ pin: '0000' }),
          },
        );
        assert.equal(res.status, 401);
        const body = await res.json();
        assert.equal(body.remainingAttempts, 5 - i);
      }
      const validShareAAgain = await fetch(
        `${url}/api/share/${encodeURIComponent(linkA.token)}/verify`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ pin: '5678' }),
        },
      );
      assert.equal(validShareAAgain.status, 200);
      const fifthShareB = await fetch(
        `${url}/api/share/${encodeURIComponent(linkB.token)}/verify`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ pin: '0000' }),
        },
      );
      assert.equal(fifthShareB.status, 429);
      const fifthShareBBody = await fifthShareB.json();
      assert.equal(fifthShareBBody.locked, true);

      resetPinAttempts('127.0.0.1', `share:${linkB.id}`);
    });
  });

  it('rate-limits peer share-link creation with HTTP 429 while skipping host requests', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'rate-limit.txt'),
        'rate-limit-content',
      );

      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_rate_peer'),
      };

      let createdCount = 0;
      let rateLimitedStatus = null;
      let rateLimitedBody = null;

      for (let i = 0; i < 40; i++) {
        const res = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ path: 'rate-limit.txt' }),
        });
        if (res.status === 201) {
          createdCount += 1;
        } else {
          rateLimitedStatus = res.status;
          rateLimitedBody = await res.json();
          break;
        }
      }

      assert.equal(
        createdCount,
        30,
        'Expected peer to hit per-minute creation rate limit at 30 requests',
      );
      assert.equal(rateLimitedStatus, 429);
      assert.equal(rateLimitedBody.code, 'SHARE_LINK_RATE_LIMITED');

      const events = getSecurityEvents(20);
      assert.ok(
        events.some((ev) => ev.type === 'share_link_rate_limited'),
        'Expected share_link_rate_limited audit event',
      );

      // Host requests bypass the creation rate limiter
      const hostRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'rate-limit.txt' }),
      });
      assert.equal(hostRes.status, 201);
    });
  });

  it('enforces per-client active-link quotas (deviceId and IP fallback) and frees slots on revoke, expire, and single-use exhaustion', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'quota.txt'), 'quota-payload');

      // 1. Peer identified by deviceId hits MAX_ACTIVE_LINKS_PER_CLIENT
      const seededDeviceLinks = [];
      for (let i = 0; i < MAX_ACTIVE_LINKS_PER_CLIENT; i++) {
        seededDeviceLinks.push(
          createShareLink({
            relPath: 'quota.txt',
            singleUse: i === 2,
            createdBy: {
              isHost: false,
              deviceId: 'dev_quota_peer',
              ip: '127.0.0.1',
            },
          }),
        );
      }

      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_quota_peer'),
      };

      const blockedRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(blockedRes.status, 429);
      const blockedBody = await blockedRes.json();
      assert.equal(blockedBody.code, 'SHARE_LINK_QUOTA_EXCEEDED');

      const events = getSecurityEvents(20);
      assert.ok(
        events.some((ev) => ev.type === 'share_link_quota_exceeded'),
        'Expected share_link_quota_exceeded audit event',
      );

      // Another distinct peer is unaffected by dev_quota_peer's quota
      const otherPeerRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-pin': '7788',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': issueDeviceToken('dev_other_peer'),
        },
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(otherPeerRes.status, 201);

      // Revoking a link frees a quota slot
      const revokeRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(seededDeviceLinks[0].id)}`,
        {
          method: 'DELETE',
          headers: peerHeaders,
        },
      );
      assert.equal(revokeRes.status, 200);

      const afterRevokeRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(afterRevokeRes.status, 201);

      // Quota is full again; expiring a link frees a slot
      seededDeviceLinks[1].expiresAt = Date.now() - 1000;
      const afterExpireRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(afterExpireRes.status, 201);

      // Quota is full again; exhausting a single-use link frees a slot
      const dlSingleUse = await fetch(
        `${url}/api/share/${encodeURIComponent(seededDeviceLinks[2].token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(dlSingleUse.status, 200);

      const afterExhaustRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(afterExhaustRes.status, 201);

      // 2. Anonymous peer without deviceId cookie falls back to normalized remote IP
      const state = stateStore.getState();
      state.officeSecurity.enabled = false;
      clearShareLinks();
      resetShareLinkRateLimiters();

      for (let i = 0; i < MAX_ACTIVE_LINKS_PER_CLIENT; i++) {
        createShareLink({
          relPath: 'quota.txt',
          createdBy: { isHost: false, deviceId: null, ip: '::ffff:127.0.0.1' },
        });
      }

      const anonBlocked = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ path: 'quota.txt' }),
      });
      assert.equal(anonBlocked.status, 429);
      const anonBody = await anonBlocked.json();
      assert.equal(anonBody.code, 'SHARE_LINK_QUOTA_EXCEEDED');
    });
  });

  it('rejects non-host creation with HTTP 503 at global capacity without evicting active host or peer links', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'capacity.txt'),
        'capacity-payload',
      );

      const hostLink = createShareLink({
        relPath: 'capacity.txt',
        createdBy: { isHost: true, deviceId: null, ip: '127.0.0.1' },
      });
      const peerLink = createShareLink({
        relPath: 'capacity.txt',
        createdBy: {
          isHost: false,
          deviceId: 'dev_protected_peer',
          ip: '10.0.0.2',
        },
      });

      // Fill remaining slots up to MAX_ACTIVE_LINKS with distinct peers
      const remaining = MAX_ACTIVE_LINKS - 2;
      for (let i = 0; i < remaining; i++) {
        createShareLink({
          relPath: 'capacity.txt',
          createdBy: {
            isHost: false,
            deviceId: `dev_filler_${Math.floor(i / MAX_ACTIVE_LINKS_PER_CLIENT)}`,
            ip: '10.0.0.9',
          },
        });
      }

      // Fresh peer with 0 links still gets 503 SHARE_LINK_CAPACITY_REACHED
      const capacityRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-pin': '7788',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': issueDeviceToken('dev_fresh_peer'),
        },
        body: JSON.stringify({ path: 'capacity.txt' }),
      });
      assert.equal(capacityRes.status, 503);
      const capacityBody = await capacityRes.json();
      assert.equal(capacityBody.code, 'SHARE_LINK_CAPACITY_REACHED');

      const events = getSecurityEvents(20);
      assert.ok(
        events.some((ev) => ev.type === 'share_link_capacity_reached'),
        'Expected share_link_capacity_reached audit event',
      );

      // Both active host link and protected peer link remain intact
      const hostMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(hostLink.token)}/meta`,
      );
      assert.equal(hostMeta.status, 200);
      const peerMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(peerLink.token)}/meta`,
      );
      assert.equal(peerMeta.status, 200);

      // Host can still create a link at global cap by evicting oldest non-host link, preserving active host links
      const hostNewRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'capacity.txt' }),
      });
      assert.equal(hostNewRes.status, 201);
      const hostMetaAfter = await fetch(
        `${url}/api/share/${encodeURIComponent(hostLink.token)}/meta`,
      );
      assert.equal(hostMetaAfter.status, 200);
    });
  });

  it('prevents a 2000-request simulated peer flood from evicting an active host share link', async () => {
    await withServer(async (url) => {
      const publicContent = 'host-active-share-link-content';
      fs.writeFileSync(path.join(UPLOADS_DIR, 'public.txt'), publicContent);

      // 1. Host creates a share link for public.txt -> 201 { id, token }
      const hostCreateRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'public.txt' }),
      });
      assert.equal(hostCreateRes.status, 201);
      const hostCreated = await hostCreateRes.json();
      assert.ok(hostCreated.id);
      assert.ok(hostCreated.token);

      // 2. Peer sends 2000 POST /api/share-links with x-airbridge-simulated-peer: 1
      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
      };

      let succeeded = 0;
      let rejected = 0;
      const batchSize = 50;
      for (let offset = 0; offset < 2000; offset += batchSize) {
        const responses = await Promise.all(
          Array.from({ length: batchSize }, () =>
            fetch(`${url}/api/share-links`, {
              method: 'POST',
              headers: peerHeaders,
              body: JSON.stringify({ path: 'public.txt' }),
            }),
          ),
        );
        for (const res of responses) {
          if (res.status === 201) {
            succeeded += 1;
          } else {
            assert.ok(
              res.status === 429 || res.status === 503,
              `Expected 429 or 503 once capped, got ${res.status}`,
            );
            rejected += 1;
          }
        }
      }

      assert.ok(
        succeeded <= MAX_ACTIVE_LINKS_PER_CLIENT,
        `Peer created too many links: ${succeeded}`,
      );
      assert.ok(
        rejected >= 1950,
        `Expected peer flood to be capped, rejected=${rejected}`,
      );

      // 3. Re-check host link: must stay active (HTTP 200)
      const afterMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(hostCreated.token)}/meta`,
      );
      assert.equal(afterMeta.status, 200);
      const afterDownload = await fetch(
        `${url}/api/share/${encodeURIComponent(hostCreated.token)}/download`,
      );
      assert.equal(afterDownload.status, 200);
      assert.equal(await afterDownload.text(), publicContent);
    });
  });

  it('excludes newly uploaded targeted files (including nested subfolders) from folder share metadata and ZIP downloads', async () => {
    await withServer(async (url) => {
      const publicBody = 'PUBLIC_MARKER_CONTENT';
      const restrictedBody = 'RESTRICTED_MARKER_SECRET';
      const nestedSecretBody = 'NESTED_SECRET_MARKER';

      // 1. Upload untargeted file shared-iso/public.txt via /api/upload
      const publicForm = new FormData();
      publicForm.append('paths', JSON.stringify(['shared-iso/public.txt']));
      publicForm.append(
        'files',
        new Blob([publicBody], { type: 'text/plain' }),
        'public.txt',
      );
      const pubUploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: publicForm,
      });
      assert.equal(pubUploadRes.status, 200);

      // 2. Create folder share link for shared-iso
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'shared-iso', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.fileCount, 1);

      // 3. Upload targeted files into shared-iso and nested subfolder shared-iso/sub
      const restrictedForm = new FormData();
      restrictedForm.append(
        'paths',
        JSON.stringify([
          'shared-iso/restricted.txt',
          'shared-iso/sub/nested-secret.txt',
        ]),
      );
      restrictedForm.append('recipients', JSON.stringify(['peer-b']));
      restrictedForm.append(
        'files',
        new Blob([restrictedBody], { type: 'text/plain' }),
        'restricted.txt',
      );
      restrictedForm.append(
        'files',
        new Blob([nestedSecretBody], { type: 'text/plain' }),
        'nested-secret.txt',
      );
      const restrictedUploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: restrictedForm,
      });
      assert.equal(restrictedUploadRes.status, 200);

      // 4. Verify /meta excludes targeted files for both simulated peer and localhost
      for (const headers of [{ 'x-airbridge-simulated-peer': '1' }, {}]) {
        const metaRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
          { headers },
        );
        assert.equal(metaRes.status, 200);
        const meta = await metaRes.json();
        assert.equal(meta.fileCount, 1);
        assert.equal(meta.size, Buffer.byteLength(publicBody));
      }

      // 5. Verify /download excludes targeted files for unauthenticated peer, recipient peer-b, and localhost
      const peerBHeaders = {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('peer-b'),
      };
      for (const headers of [
        { 'x-airbridge-simulated-peer': '1' },
        peerBHeaders,
        {},
      ]) {
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download?compress=0`,
          { headers },
        );
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get('content-type'), 'application/zip');
        const zipBuf = Buffer.from(await dlRes.arrayBuffer());
        assert.equal(zipBuf[0], 0x50);
        assert.equal(zipBuf[1], 0x4b);
        const rawStr = zipBuf.toString('latin1');
        assert.ok(rawStr.includes('shared-iso/public.txt'));
        assert.ok(rawStr.includes(publicBody));
        assert.ok(!rawStr.includes('restricted.txt'));
        assert.ok(!rawStr.includes(restrictedBody));
        assert.ok(!rawStr.includes('nested-secret.txt'));
        assert.ok(!rawStr.includes(nestedSecretBody));
      }
    });
  });

  it('returns 403 without burning single-use quota when all files in a shared folder become targeted', async () => {
    await withServer(async (url) => {
      const folderDir = path.join(UPLOADS_DIR, 'all-targeted-folder');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(
        path.join(folderDir, 'only.txt'),
        'secret-after-targeting',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'all-targeted-folder', singleUse: true }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      stateStore.setTargetedFile('all-targeted-folder/only.txt', {
        recipientIds: ['peer-b'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.fileCount, 0);
      assert.equal(meta.size, 0);

      // Both simulated peer and localhost receive 403 and do not consume the single-use link
      for (const headers of [{ 'x-airbridge-simulated-peer': '1' }, {}]) {
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download`,
          { headers },
        );
        assert.equal(dlRes.status, 403);
      }
      assert.equal(getShareLinkById(created.id).downloadCount, 0);
    });
  });

  it('rejects single-file share links when the target becomes restricted by recipients, maxDownloads, or expiresAt', async () => {
    await withServer(async (url) => {
      const cases = [
        {
          name: 'single-restricted-recipient.txt',
          meta: {
            recipientIds: ['peer-b'],
            maxDownloads: null,
            downloadCount: 0,
            expiresAt: null,
          },
        },
        {
          name: 'single-restricted-quota.txt',
          meta: {
            recipientIds: [],
            maxDownloads: 1,
            downloadCount: 0,
            expiresAt: null,
          },
        },
        {
          name: 'single-restricted-expiry.txt',
          meta: {
            recipientIds: [],
            maxDownloads: null,
            downloadCount: 0,
            expiresAt: Date.now() + 60_000,
          },
        },
      ];

      for (const tc of cases) {
        fs.writeFileSync(path.join(UPLOADS_DIR, tc.name), `content-${tc.name}`);
        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: tc.name }),
        });
        assert.equal(createRes.status, 201);
        const created = await createRes.json();

        stateStore.setTargetedFile(tc.name, tc.meta);

        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download`,
          {
            headers: { 'x-airbridge-simulated-peer': '1' },
          },
        );
        assert.equal(
          dlRes.status,
          410,
          `Expected 410 for newly targeted ${tc.name}`,
        );

        const metaRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        );
        assert.equal(
          metaRes.status,
          410,
          `Expected 410 on /meta for newly targeted ${tc.name}`,
        );
      }
    });
  });

  it('invalidates share links case-insensitively when caseInsensitive is enabled', () => {
    const fileLink = createShareLink({
      relPath: 'Shared/Report.txt',
      isDirectory: false,
    });
    const childLink = createShareLink({
      relPath: 'Shared/Sub/Doc.txt',
      isDirectory: false,
    });
    const siblingLink = createShareLink({
      relPath: 'SharedOther/Doc.txt',
      isDirectory: false,
    });

    // Case-sensitive mode does not match different casing
    assert.equal(
      invalidateShareLinksForPath('shared/report.txt', {
        caseInsensitive: false,
      }),
      0,
    );
    assert.equal(getShareLinkById(fileLink.id).revoked, false);

    // Case-insensitive mode matches exact file with different casing
    assert.equal(
      invalidateShareLinksForPath('shared/report.txt', {
        caseInsensitive: true,
      }),
      1,
    );
    assert.equal(getShareLinkById(fileLink.id).revoked, true);
    assert.equal(getShareLinkById(childLink.id).revoked, false);

    // Case-insensitive mode matches descendant paths but not prefix-similar siblings
    assert.equal(
      invalidateShareLinksForPath('shared', { caseInsensitive: true }),
      1,
    );
    assert.equal(getShareLinkById(childLink.id).revoked, true);
    assert.equal(getShareLinkById(siblingLink.id).revoked, false);
  });

  it('invalidates share links case-insensitively on POST /api/files/rename when stateStore.caseInsensitive is enabled', async () => {
    const prevCaseInsensitive = stateStore.caseInsensitive;
    stateStore.caseInsensitive = true;

    const reportUpper = path.join(UPLOADS_DIR, 'Report.txt');
    const reportLower = path.join(UPLOADS_DIR, 'report.txt');
    const archivedPath = path.join(UPLOADS_DIR, 'archived.txt');
    const caseOnlyUpper = path.join(UPLOADS_DIR, 'CaseOnly.txt');
    const caseOnlyLower = path.join(UPLOADS_DIR, 'caseonly.txt');
    const docsUpper = path.join(UPLOADS_DIR, 'Docs');
    const docsLower = path.join(UPLOADS_DIR, 'docs');
    const docsArchive = path.join(UPLOADS_DIR, 'docs-archive');
    const docsOther = path.join(UPLOADS_DIR, 'DocsOther');

    try {
      await withServer(async (url) => {
        // 1. Case-variant file rename revokes active share link and blocks downloading a new file at the original path
        fs.writeFileSync(reportUpper, 'ORIGINAL_SENSITIVE_CONTENT');
        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'Report.txt', expiresIn: '1h' }),
        });
        assert.equal(createRes.status, 201);
        const created = await createRes.json();

        // Simulate case-variant on-disk path and rename via POST /api/files/rename
        fs.renameSync(reportUpper, reportLower);
        const renameRes = await fetch(`${url}/api/files/rename`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'report.txt', newName: 'archived.txt' }),
        });
        assert.equal(renameRes.status, 200);
        assert.equal(getShareLinkById(created.id).revoked, true);

        fs.writeFileSync(reportUpper, 'NEW_UNRELATED_FILE_CANARY');
        const downloadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(downloadRes.status, 410);

        // 2. Case-only file rename revokes share link
        fs.writeFileSync(caseOnlyUpper, 'case-only content');
        const caseOnlyCreate = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'CaseOnly.txt', expiresIn: '1h' }),
        });
        assert.equal(caseOnlyCreate.status, 201);
        const caseOnlyLink = await caseOnlyCreate.json();

        const caseOnlyRename = await fetch(`${url}/api/files/rename`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'CaseOnly.txt',
            newName: 'caseonly.txt',
          }),
        });
        assert.equal(caseOnlyRename.status, 200);
        assert.equal(getShareLinkById(caseOnlyLink.id).revoked, true);

        // 3. Case-variant folder rename revokes descendant share links but preserves prefix-similar siblings
        fs.mkdirSync(path.join(docsUpper, 'Sub'), { recursive: true });
        fs.writeFileSync(
          path.join(docsUpper, 'Sub', 'Brief.txt'),
          'nested brief',
        );
        fs.mkdirSync(docsOther, { recursive: true });
        fs.writeFileSync(path.join(docsOther, 'Keep.txt'), 'sibling content');

        const childCreate = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'Docs/Sub/Brief.txt', expiresIn: '1h' }),
        });
        assert.equal(childCreate.status, 201);
        const childLink = await childCreate.json();

        const siblingCreate = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'DocsOther/Keep.txt', expiresIn: '1h' }),
        });
        assert.equal(siblingCreate.status, 201);
        const siblingLink = await siblingCreate.json();

        fs.renameSync(docsUpper, docsLower);
        const folderRename = await fetch(`${url}/api/files/rename`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'docs', newName: 'docs-archive' }),
        });
        assert.equal(folderRename.status, 200);
        assert.equal(getShareLinkById(childLink.id).revoked, true);
        assert.equal(getShareLinkById(siblingLink.id).revoked, false);
      });
    } finally {
      stateStore.caseInsensitive = prevCaseInsensitive;
      for (const target of [
        reportUpper,
        reportLower,
        archivedPath,
        caseOnlyUpper,
        caseOnlyLower,
        docsUpper,
        docsLower,
        docsArchive,
        docsOther,
      ]) {
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch {}
      }
    }
  });

  it('includes httpsPort in /api/share/:token/meta only when HTTPS is configured', async () => {
    const express = require('express');
    const { createShareLinksPublicRouter } = require('../routes/shareLinks');
    const { createShareLink } = require('../security/shareLinks');

    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'Quarterly-Budget.pdf.abenc'),
      'ABENC1-ciphertext',
    );
    const created = createShareLink({
      relPath: 'Quarterly-Budget.pdf.abenc',
      name: 'Quarterly-Budget.pdf.abenc',
      isDirectory: false,
      size: 17,
      expiresIn: '1h',
      requirePin: false,
      singleUse: false,
    });

    let configuredHttpsPort = 5443;
    const customApp = express();
    customApp.use(
      '/api/share',
      createShareLinksPublicRouter({
        UPLOADS_DIR,
        serveScopedFile: (_req, res) => res.status(200).send('ok'),
        streamScopedFolderZip: (_req, res) => res.status(200).send('ok'),
        getHttpsPort: () => configuredHttpsPort,
      }),
    );

    const customServer = http.createServer(customApp);
    await new Promise((resolve) =>
      customServer.listen(0, '127.0.0.1', resolve),
    );
    const customUrl = `http://127.0.0.1:${customServer.address().port}`;
    try {
      const withHttpsRes = await fetch(
        `${customUrl}/api/share/${encodeURIComponent(created.token)}/meta`,
      );
      assert.equal(withHttpsRes.status, 200);
      const withHttpsMeta = await withHttpsRes.json();
      assert.equal(withHttpsMeta.name, 'Quarterly-Budget.pdf.abenc');
      assert.equal(withHttpsMeta.httpsPort, 5443);

      configuredHttpsPort = null;
      const withoutHttpsRes = await fetch(
        `${customUrl}/api/share/${encodeURIComponent(created.token)}/meta`,
      );
      assert.equal(withoutHttpsRes.status, 200);
      const withoutHttpsMeta = await withoutHttpsRes.json();
      assert.equal(withoutHttpsMeta.httpsPort, undefined);
    } finally {
      await new Promise((resolve) => customServer.close(resolve));
    }
  });

  it('supports Receive-via-Link guest upload assertions and host approval flow', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          expiresIn: '1h',
          requirePin: true,
          pin: '2468',
          singleUse: true,
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.mode, 'receive');
      assert.equal(meta.requirePin, true);
      assert.equal(meta.verified, false);
      assert.deepEqual(meta.items, []);

      // Upload without PIN returns 401
      const noPinForm = new FormData();
      noPinForm.append(
        'files',
        new Blob(['hello'], { type: 'text/plain' }),
        'guest-photo.txt',
      );
      const noPinRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: noPinForm,
        },
      );
      assert.equal(noPinRes.status, 401);

      // Verify PIN
      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '2468' }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();

      // Reject hidden dotfile upload
      const hiddenForm = new FormData();
      hiddenForm.append(
        'files',
        new Blob(['secret'], { type: 'text/plain' }),
        '.env',
      );
      const hiddenRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
          body: hiddenForm,
        },
      );
      assert.equal(hiddenRes.status, 403);

      // Reject traversal path via paths field
      const traversalForm = new FormData();
      traversalForm.append('paths', JSON.stringify(['../escape.txt']));
      traversalForm.append(
        'files',
        new Blob(['bad'], { type: 'text/plain' }),
        'escape.txt',
      );
      const traversalRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
          body: traversalForm,
        },
      );
      assert.equal(traversalRes.status, 403);

      // Valid guest upload writes into isolated dropFolder
      const goodForm = new FormData();
      goodForm.append(
        'files',
        new Blob(['photo-1-data'], { type: 'text/plain' }),
        'vacation1.txt',
      );
      goodForm.append(
        'files',
        new Blob(['photo-2-data'], { type: 'text/plain' }),
        'vacation2.txt',
      );
      const uploadRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
          body: goodForm,
        },
      );
      assert.equal(uploadRes.status, 201);
      const setCookie = uploadRes.headers.get('set-cookie') || '';
      assert.ok(!setCookie.includes('airbridge_session'));
      const uploadBody = await uploadRes.json();
      assert.equal(uploadBody.success, true);
      assert.equal(uploadBody.uploadedCount, 2);

      // Files exist inside the isolated drop folder
      const dropDir = path.join(UPLOADS_DIR, created.dropFolder);
      assert.equal(
        fs.readFileSync(path.join(dropDir, 'vacation1.txt'), 'utf8'),
        'photo-1-data',
      );
      assert.equal(
        fs.readFileSync(path.join(dropDir, 'vacation2.txt'), 'utf8'),
        'photo-2-data',
      );

      // Single-use receive link is now exhausted (HTTP 410)
      const secondMeta = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(secondMeta.status, 410);
      assert.equal((await secondMeta.json()).status, 'exhausted');
    });
  });

  it('preserves original file modification times on Receive-via-Link guest uploads', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'vacation-mtime-drop',
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      const expectedMs1 = Date.UTC(2022, 4, 18, 11, 22, 33);
      const expectedMs2 = Date.UTC(2021, 0, 9, 4, 5, 6);
      const form = new FormData();
      form.append(
        'paths',
        JSON.stringify([
          'trip/photo1.jpg',
          'trip/photo2.jpg',
          'trip/invalid.txt',
        ]),
      );
      form.append('mtimes', JSON.stringify([expectedMs1, expectedMs2, -1000]));
      form.append(
        'files',
        new Blob(['img-1'], { type: 'image/jpeg' }),
        'trip/photo1.jpg',
      );
      form.append(
        'files',
        new Blob(['img-2'], { type: 'image/jpeg' }),
        'trip/photo2.jpg',
      );
      form.append(
        'files',
        new Blob(['txt-3'], { type: 'text/plain' }),
        'trip/invalid.txt',
      );

      const uploadRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: form,
        },
      );
      assert.equal(uploadRes.status, 201);

      const dropDir = path.join(UPLOADS_DIR, created.dropFolder);
      const stat1 = fs.statSync(path.join(dropDir, 'trip', 'photo1.jpg'));
      const stat2 = fs.statSync(path.join(dropDir, 'trip', 'photo2.jpg'));
      const stat3 = fs.statSync(path.join(dropDir, 'trip', 'invalid.txt'));
      assert.ok(
        Math.abs(stat1.mtimeMs - expectedMs1) <= 1000,
        `expected photo1.jpg mtime ~${expectedMs1}, got ${stat1.mtimeMs}`,
      );
      assert.ok(
        Math.abs(stat2.mtimeMs - expectedMs2) <= 1000,
        `expected photo2.jpg mtime ~${expectedMs2}, got ${stat2.mtimeMs}`,
      );
      assert.ok(stat3.size > 0, 'file with invalid mtime must still be saved');
    });
  });

  it('enforces live host approval when autoAccept is off and auto-approves pending requests when toggled on via PATCH', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'ApprovalDoc.txt'),
        'host-approved-payload',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'ApprovalDoc.txt',
          expiresIn: '1h',
          autoAccept: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.autoAccept, false);

      // Direct download without approval is blocked with 403
      const blockedDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(blockedDl.status, 403);

      // Guest 1 requests access -> 202 pending
      const req1Res = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
            'user-agent':
              'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
          },
          body: JSON.stringify({ action: 'download' }),
        },
      );
      assert.equal(req1Res.status, 202);
      const req1 = await req1Res.json();
      assert.equal(req1.status, 'pending');
      assert.ok(req1.requestId);

      // Host inspects pending requests
      const inspectRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(inspectRes.status, 200);
      const inspected = await inspectRes.json();
      assert.equal(inspected.pendingRequests.length, 1);
      assert.equal(inspected.pendingRequests[0].id, req1.requestId);
      assert.equal(inspected.pendingRequests[0].deviceLabel, 'iPhone · Safari');

      // Host declines Guest 1
      const declineRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}/requests/${encodeURIComponent(req1.requestId)}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'decline' }),
        },
      );
      assert.equal(declineRes.status, 200);

      const status1Res = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(req1.requestId)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(status1Res.status, 200);
      const status1 = await status1Res.json();
      assert.equal(status1.status, 'declined');
      assert.equal(status1.approvalToken, undefined);

      // Guest 2 requests access, then host switches Auto Accept ON via PATCH without changing token
      const req2Res = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ action: 'download' }),
        },
      );
      assert.equal(req2Res.status, 202);
      const req2 = await req2Res.json();

      const patchRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ autoAccept: true }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.id, created.id);
      assert.equal(
        patched.token,
        created.token,
        'Toggling Auto Accept must not change link URL/token',
      );
      assert.equal(patched.autoAccept, true);
      assert.equal(patched.pendingRequests.length, 0);

      // Guest 2's previously pending request is now automatically approved
      const status2Res = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(req2.requestId)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(status2Res.status, 200);
      const status2 = await status2Res.json();
      assert.equal(status2.status, 'approved');
      assert.ok(status2.approvalToken);

      // Guest 2 downloads successfully with approval token
      const approvedDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?approval=${encodeURIComponent(status2.approvalToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(approvedDl.status, 200);
      assert.equal(await approvedDl.text(), 'host-approved-payload');
    });
  });

  it('automatically expires pending approval requests after 2 minutes', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'ExpireReq.txt'), 'ttl-test');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'ExpireReq.txt',
          autoAccept: false,
        }),
      });
      const created = await createRes.json();

      const reqRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ action: 'download' }),
        },
      );
      const reqBody = await reqRes.json();
      assert.equal(reqBody.status, 'pending');

      // Fast-forward the request's expiresAt past 2 minutes
      const linkRec = getShareLinkById(created.id);
      const pendingRec = linkRec.pendingRequests.get(reqBody.requestId);
      pendingRec.expiresAt = Date.now() - 1000;

      const statusRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(reqBody.requestId)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.status, 'expired');
      assert.equal(statusBody.approvalToken, undefined);
    });
  });

  it('updates share links in place via PATCH without rotating token and invalidates old PIN grants', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Editable.txt'),
        'editable-content',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Editable.txt',
          expiresIn: '15m',
          requirePin: true,
          pin: '1122',
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Verify with initial PIN
      const verify1 = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '1122' }),
        },
      );
      assert.equal(verify1.status, 200);
      const { accessToken: oldAccessToken } = await verify1.json();

      // Other non-host peer cannot PATCH host's link
      const forbiddenPatch = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-pin': '7788',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': issueDeviceToken('dev_intruder'),
          },
          body: JSON.stringify({ singleUse: true }),
        },
      );
      assert.equal(forbiddenPatch.status, 403);

      // Invalid PIN format returns 400
      const badPinRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ requirePin: true, pin: '12ab' }),
        },
      );
      assert.equal(badPinRes.status, 400);

      // In-place PATCH updates expiry, PIN, and singleUse while preserving id & token
      const patchRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            expiresIn: '24h',
            requirePin: true,
            pin: '3344',
            singleUse: true,
          }),
        },
      );
      assert.equal(patchRes.status, 200);
      const updated = await patchRes.json();
      assert.equal(updated.id, created.id);
      assert.equal(updated.token, created.token);
      assert.equal(updated.sharePath, created.sharePath);
      assert.equal(updated.expiresIn, '24h');
      assert.equal(updated.pin, '3344');
      assert.equal(updated.singleUse, true);
      assert.ok(updated.expiresAt > created.expiresAt);

      // Old PIN access token is invalidated after PIN change
      const staleDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(oldAccessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(staleDl.status, 401);

      // New PIN works
      const verify2 = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '3344' }),
        },
      );
      assert.equal(verify2.status, 200);
      const { accessToken: newAccessToken } = await verify2.json();
      const okDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(newAccessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(okDl.status, 200);
      assert.equal(await okDl.text(), 'editable-content');

      // Exhausted single-use link cannot be patched (410)
      const exhaustedPatch = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ singleUse: false }),
        },
      );
      assert.equal(exhaustedPatch.status, 410);
    });
  });

  it('pushes minimal SSE status events on PIN update, revocation, exhaustion, and expiry, and enforces connection caps', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'LiveEvents.txt'),
        'sse-test-body',
      );

      const createLink = async (extra = {}) => {
        const res = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'LiveEvents.txt',
            expiresIn: '1h',
            ...extra,
          }),
        });
        assert.equal(res.status, 201);
        return res.json();
      };

      const openSse = (token) =>
        new Promise((resolve, reject) => {
          const req = http.get(
            `${url}/api/share/${encodeURIComponent(token)}/events`,
            {
              headers: {
                Accept: 'text/event-stream',
                'x-airbridge-simulated-peer': 'true',
              },
            },
            (res) => {
              const events = [];
              let buf = '';
              let closed = false;
              let onEventWaiters = [];
              let onCloseWaiters = [];

              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                buf += chunk;
                const blocks = buf.split('\n\n');
                buf = blocks.pop() || '';
                for (const block of blocks) {
                  const dataLine = block
                    .split('\n')
                    .find((l) => l.startsWith('data: '));
                  if (dataLine) {
                    const parsed = JSON.parse(dataLine.slice(6));
                    events.push(parsed);
                    for (const w of onEventWaiters.splice(0)) w(parsed);
                  }
                }
              });
              res.on('end', () => {
                closed = true;
                for (const w of onCloseWaiters.splice(0)) w();
              });

              resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                events,
                waitForEvent: (index = events.length) =>
                  events[index]
                    ? Promise.resolve(events[index])
                    : new Promise((r) => onEventWaiters.push(r)),
                waitForClose: () =>
                  closed
                    ? Promise.resolve()
                    : new Promise((r) => onCloseWaiters.push(r)),
                close: () => {
                  req.destroy();
                },
              });
            },
          );
          req.on('error', reject);
        });

      // 1. PIN update + revocation closes stream with minimal payload
      const link1 = await createLink({ requirePin: false });
      const sse1 = await openSse(link1.token);
      assert.equal(sse1.statusCode, 200);
      assert.ok(
        String(sse1.headers['content-type']).includes('text/event-stream'),
      );

      const pinEventPromise = sse1.waitForEvent(0);
      await fetch(`${url}/api/share-links/${encodeURIComponent(link1.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ requirePin: true, pin: '5678' }),
      });
      const pinEvent = await pinEventPromise;
      assert.equal(pinEvent.status, 'pin_updated');
      assert.equal(pinEvent.requirePin, true);
      assert.equal(pinEvent.path, undefined);
      assert.equal(pinEvent.name, undefined);
      assert.equal(pinEvent.pin, undefined);

      const revEventPromise = sse1.waitForEvent(1);
      const revClosePromise = sse1.waitForClose();
      await fetch(`${url}/api/share-links/${encodeURIComponent(link1.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      const revEvent = await revEventPromise;
      assert.equal(revEvent.status, 'revoked');
      await revClosePromise;

      // 2. Single-use download pushes download_started, download_completed, then exhausted and closes stream
      const link2 = await createLink({ singleUse: true });
      const sse2 = await openSse(link2.token);
      const exClosePromise = sse2.waitForClose();
      const dlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link2.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(dlRes.status, 200);
      await dlRes.text();
      await exClosePromise;
      assert.deepEqual(
        sse2.events.map((ev) => ev.status),
        ['download_started', 'download_completed', 'exhausted'],
      );

      // 3. Per-IP SSE connection cap rejects excess connections with 429
      const link3 = await createLink();
      const openStreams = [];
      try {
        for (let i = 0; i < MAX_SSE_PER_IP; i++) {
          const s = await openSse(link3.token);
          assert.equal(s.statusCode, 200);
          openStreams.push(s);
        }
        const cappedRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link3.token)}/events`,
          {
            headers: {
              Accept: 'text/event-stream',
              'x-airbridge-simulated-peer': 'true',
            },
          },
        );
        assert.equal(cappedRes.status, 429);
      } finally {
        for (const s of openStreams) s.close();
      }
    });
  });

  it('serves branded HTML error pages on direct browser downloads while preserving JSON for API clients', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'HtmlError.txt'),
        'html-error-body',
      );

      const created = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'HtmlError.txt',
            requirePin: true,
            pin: '2468',
          }),
        })
      ).json();

      // Browser Accept: text/html on PIN-protected link returns HTML 401 with link to /s/:token
      const pinHtmlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            Accept:
              'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'x-airbridge-simulated-peer': 'true',
          },
        },
      );
      assert.equal(pinHtmlRes.status, 401);
      assert.ok(
        String(pinHtmlRes.headers.get('content-type')).includes('text/html'),
      );
      const pinHtml = await pinHtmlRes.text();
      assert.ok(pinHtml.includes('PIN verification required'));
      assert.ok(pinHtml.includes(`/s/${encodeURIComponent(created.token)}`));

      // API client Accept: application/json still gets JSON 401
      const pinJsonRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            Accept: 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
        },
      );
      assert.equal(pinJsonRes.status, 401);
      assert.ok(
        String(pinJsonRes.headers.get('content-type')).includes(
          'application/json',
        ),
      );

      // Revoke and check browser HTML 410 vs API JSON 410
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });

      const revHtmlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            Accept: 'text/html,*/*;q=0.8',
            'x-airbridge-simulated-peer': 'true',
          },
        },
      );
      assert.equal(revHtmlRes.status, 410);
      assert.ok(
        String(revHtmlRes.headers.get('content-type')).includes('text/html'),
      );
      const revHtml = await revHtmlRes.text();
      assert.ok(revHtml.includes('Share link revoked'));

      const revJsonRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: {
            Accept: 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
        },
      );
      assert.equal(revJsonRes.status, 410);
      assert.ok(
        String(revJsonRes.headers.get('content-type')).includes(
          'application/json',
        ),
      );
      assert.equal((await revJsonRes.json()).status, 'revoked');
    });
  });

  it('broadcasts share_links_updated over the room WebSocket on create, update, consume, and revoke', async () => {
    fs.writeFileSync(path.join(UPLOADS_DIR, 'WsSync.txt'), 'ws-sync-body');

    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
    );
    const received = [];

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'share_links_updated') {
            received.push(msg);
          }
        } catch {}
      });

      const waitForAction = (action) =>
        new Promise((resolve, reject) => {
          const existing = received.find((m) => m.action === action);
          if (existing) return resolve(existing);
          const timeout = setTimeout(
            () => reject(new Error(`Timed out waiting for ${action}`)),
            2000,
          );
          const onMsg = (raw) => {
            try {
              const msg = JSON.parse(raw.toString());
              if (msg.type === 'share_links_updated' && msg.action === action) {
                clearTimeout(timeout);
                ws.off('message', onMsg);
                resolve(msg);
              }
            } catch {}
          };
          ws.on('message', onMsg);
        });

      const pCreated = waitForAction('created');
      const created = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'WsSync.txt' }),
        })
      ).json();
      assert.equal((await pCreated).id, created.id);

      const pUpdated = waitForAction('updated');
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ expiresIn: '24h' }),
      });
      assert.equal((await pUpdated).id, created.id);

      const pConsumed = waitForAction('consumed');
      await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal((await pConsumed).id, created.id);

      const pRevoked = waitForAction('revoked');
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal((await pRevoked).id, created.id);
    } finally {
      ws.close();
      await new Promise((resolve) => mainServer.close(resolve));
    }
  });

  it('enforces roomSettings.allowUploads on receive link creation, updates, and uploads even when toggled after link creation', async () => {
    await withServer(async (url) => {
      const state = stateStore.getState();
      state.officeSecurity.enabled = false;
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'ReadOnlySend.txt'),
        'send-still-works',
      );

      const peerId = 'dev_peer_readonly_check';
      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-token': issueDeviceToken(peerId),
      };

      // 1. Peer creates a receive link while allowUploads is true (autoAccept: false so we can also test PATCH)
      const preCreateRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({
          mode: 'receive',
          name: 'pre-existing-drop',
          autoAccept: false,
        }),
      });
      assert.equal(preCreateRes.status, 201);
      const preExistingLink = await preCreateRes.json();

      // Host also creates an autoAccept receive link while allowUploads is true
      const hostCreateRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'host-drop',
          autoAccept: true,
        }),
      });
      assert.equal(hostCreateRes.status, 201);
      const hostLink = await hostCreateRes.json();

      // 2. Host disables uploads (read-only room)
      const settingsRes = await fetch(`${url}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          allowUploads: false,
          requireReceiveReview: false,
        }),
      });
      assert.equal(settingsRes.status, 200);

      // 3. Non-host peer cannot create a new receive link under allowUploads: false
      const blockedCreateRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({
          mode: 'receive',
          name: 'canary-drop',
          autoAccept: true,
        }),
      });
      assert.equal(blockedCreateRes.status, 403);

      // Send-mode share links are unaffected by allowUploads: false
      const sendCreateRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ mode: 'send', path: 'ReadOnlySend.txt' }),
      });
      assert.equal(sendCreateRes.status, 201);

      // 4. Non-host peer cannot toggle autoAccept: true on an existing receive link under allowUploads: false
      const blockedPatchRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(preExistingLink.id)}`,
        {
          method: 'PATCH',
          headers: peerHeaders,
          body: JSON.stringify({ autoAccept: true }),
        },
      );
      assert.equal(blockedPatchRes.status, 403);

      // 5. Public request-access and upload on pre-existing receive links are rejected with 403 and write no files
      for (const link of [preExistingLink, hostLink]) {
        const reqAccessRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/request-access`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': 'true',
            },
            body: JSON.stringify({ fileNames: ['canary.txt'], totalSize: 12 }),
          },
        );
        assert.equal(reqAccessRes.status, 403);

        const uploadForm = new FormData();
        uploadForm.append(
          'files',
          new Blob(['canary-payload'], { type: 'text/plain' }),
          'canary.txt',
        );
        const uploadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': 'true' },
            body: uploadForm,
          },
        );
        assert.equal(uploadRes.status, 403);

        const dropDir = path.join(UPLOADS_DIR, link.dropFolder);
        assert.equal(
          fs.existsSync(dropDir),
          false,
          `No drop folder should be created for ${link.id} when uploads are disabled`,
        );
      }
    });
  });

  it('deduplicates ancestor lstat and root realpath syscalls for multi-file and nested folder bundles while preserving item order', async () => {
    await withServer(async (url) => {
      const nestedDir = path.join(UPLOADS_DIR, 'dedup-bundle', 'lvl2', 'lvl3');
      fs.mkdirSync(nestedDir, { recursive: true });
      const bundlePaths = [];
      for (let i = 0; i < 20; i++) {
        const name = `item_${String(i).padStart(2, '0')}.txt`;
        fs.writeFileSync(path.join(nestedDir, name), `bundle-data-${i}`);
        bundlePaths.push(`dedup-bundle/lvl2/lvl3/${name}`);
      }

      // Include a duplicate entry to confirm deterministic deduplication and ordering
      const requestPaths = [...bundlePaths, bundlePaths[3]];

      const origLstat = fs.promises.lstat;
      const origRealpath = fs.promises.realpath;
      const origRealpathNative = fs.realpath.native;
      let lstatCount = 0;
      let realpathCount = 0;

      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        return origLstat.apply(fs.promises, args);
      };
      fs.promises.realpath = async (...args) => {
        realpathCount += 1;
        return origRealpath.apply(fs.promises, args);
      };
      fs.realpath.native = (...args) => {
        realpathCount += 1;
        return origRealpathNative.apply(fs.realpath, args);
      };

      try {
        // 1. POST /api/share-links
        lstatCount = 0;
        realpathCount = 0;
        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            paths: requestPaths,
            expiresIn: '1h',
            autoAccept: true,
          }),
        });
        assert.equal(createRes.status, 201);
        const created = await createRes.json();
        assert.equal(created.items.length, 20);
        assert.deepEqual(
          created.items.map((item) => item.name),
          bundlePaths.map((p) => path.basename(p)),
        );
        // 3 shared ancestor dirs + 21 leaf checks (20 unique + 1 dup) = 24 lstats (vs 105 serial)
        assert.ok(
          lstatCount <= 26,
          `Expected deduplicated lstat count <= 26 on create, got ${lstatCount}`,
        );
        // 1 root realpath + 21 leaf realpaths = 22 realpaths (vs 42 serial)
        assert.ok(
          realpathCount <= 24,
          `Expected deduplicated realpath count <= 24 on create, got ${realpathCount}`,
        );

        // 2. GET /api/share/:token/meta
        lstatCount = 0;
        realpathCount = 0;
        const metaRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(metaRes.status, 200);
        const meta = await metaRes.json();
        assert.equal(meta.items.length, 20);
        assert.deepEqual(
          meta.items.map((item) => item.name),
          bundlePaths.map((p) => path.basename(p)),
        );
        // 3 shared ancestor dirs + 20 leaf files = 23 lstats (vs 100 serial)
        assert.equal(lstatCount, 23);
        // 1 root realpath + 20 leaf realpaths = 21 realpaths (vs 40 serial)
        assert.equal(realpathCount, 21);

        // 3. Nested folder bundle download reuses verifiedDirs and bounded concurrency
        const folderBundlePaths = [];
        for (let f = 0; f < 2; f++) {
          const folderRel = `dedup-folders/folder_${f}`;
          folderBundlePaths.push(folderRel);
          const subDir = path.join(UPLOADS_DIR, folderRel, 'inner', 'deep');
          fs.mkdirSync(subDir, { recursive: true });
          for (let j = 0; j < 10; j++) {
            fs.writeFileSync(
              path.join(subDir, `nested_${j}.txt`),
              `nested-${f}-${j}`,
            );
          }
        }

        const folderCreateRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            paths: folderBundlePaths,
            expiresIn: '1h',
            autoAccept: true,
          }),
        });
        assert.equal(folderCreateRes.status, 201);
        const folderLink = await folderCreateRes.json();

        // Warm directory stats cache via /meta
        const warmMeta = await fetch(
          `${url}/api/share/${encodeURIComponent(folderLink.token)}/meta`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(warmMeta.status, 200);

        lstatCount = 0;
        realpathCount = 0;
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(folderLink.token)}/download`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(dlRes.status, 200);
        const zipBuf = Buffer.from(await dlRes.arrayBuffer());
        assert.ok(zipBuf.length > 0);
        // 20 nested leaf files + 7 unique dirs = 27 lstats (vs 106+ unoptimized)
        assert.ok(
          lstatCount <= 35,
          `Expected deduplicated folder bundle download lstats <= 35, got ${lstatCount}`,
        );
        assert.equal(realpathCount, 3);
      } finally {
        fs.promises.lstat = origLstat;
        fs.promises.realpath = origRealpath;
        fs.realpath.native = origRealpathNative;
      }
    });
  });

  it('enforces roomSettings.requireReceiveReview on receive link creation, updates, approval decisions, and uploads', async () => {
    await withServer(async (url) => {
      const state = stateStore.getState();
      state.officeSecurity.enabled = false;

      const peerId = 'dev_peer_review_check';
      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-token': issueDeviceToken(peerId),
      };
      const hostHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };

      // 1. Peer creates a receive link with autoAccept: true BEFORE requireReceiveReview is turned on
      const preLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({
          mode: 'receive',
          name: 'pre-review-drop',
          autoAccept: true,
        }),
      });
      assert.equal(preLinkRes.status, 201);
      const preLink = await preLinkRes.json();
      assert.equal(preLink.autoAccept, true);

      // Obtain an auto-accepted approval token before requireReceiveReview is enabled
      const preTokenRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ fileNames: ['pre-token.txt'], totalSize: 10 }),
        },
      );
      assert.equal(preTokenRes.status, 200);
      const preTokenBody = await preTokenRes.json();
      assert.equal(preTokenBody.status, 'approved');
      assert.ok(preTokenBody.approvalToken);

      // 2. Host enables requireReceiveReview: true
      const settingsRes = await fetch(`${url}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          allowUploads: true,
          requireReceiveReview: true,
        }),
      });
      assert.equal(settingsRes.status, 200);

      // 3. Non-host peer explicitly requesting autoAccept: true is rejected with 403
      const blockedAutoAcceptRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({
          mode: 'receive',
          name: 'blocked-auto',
          autoAccept: true,
        }),
      });
      assert.equal(blockedAutoAcceptRes.status, 403);

      // Non-host peer omitting autoAccept gets autoAccept forced to false
      const forcedFalseRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ mode: 'receive', name: 'review-drop' }),
      });
      assert.equal(forcedFalseRes.status, 201);
      const forcedFalseLink = await forcedFalseRes.json();
      assert.equal(forcedFalseLink.autoAccept, false);

      // Non-host peer cannot toggle autoAccept: true via PATCH
      const blockedPatchRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(forcedFalseLink.id)}`,
        {
          method: 'PATCH',
          headers: peerHeaders,
          body: JSON.stringify({ autoAccept: true }),
        },
      );
      assert.equal(blockedPatchRes.status, 403);

      // 4. Pre-existing autoAccept: true link now reports autoAccept: false in meta and blocks direct or non-host-approved uploads
      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/meta`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(metaRes.status, 200);
      assert.equal((await metaRes.json()).autoAccept, false);

      const directForm = new FormData();
      directForm.append(
        'files',
        new Blob(['direct-bypass'], { type: 'text/plain' }),
        'direct.txt',
      );
      const directUploadRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: directForm,
        },
      );
      assert.equal(directUploadRes.status, 403);

      const staleTokenForm = new FormData();
      staleTokenForm.append(
        'files',
        new Blob(['stale-token'], { type: 'text/plain' }),
        'stale.txt',
      );
      const staleTokenRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/upload`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-approval': preTokenBody.approvalToken,
          },
          body: staleTokenForm,
        },
      );
      assert.equal(staleTokenRes.status, 403);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, preLink.dropFolder)),
        false,
      );

      // 5. Requesting access on the pre-existing link stays pending (202), cannot be self-approved by non-host creator, and succeeds after host approval
      const pendingReqRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ fileNames: ['approved.txt'], totalSize: 16 }),
        },
      );
      assert.equal(pendingReqRes.status, 202);
      const pendingReq = await pendingReqRes.json();
      assert.equal(pendingReq.status, 'pending');

      // Non-host creator cannot self-approve under requireReceiveReview: true
      const peerApproveRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(preLink.id)}/requests/${encodeURIComponent(pendingReq.requestId)}/decision`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ decision: 'accept' }),
        },
      );
      assert.equal(peerApproveRes.status, 403);

      // Host approves the pending request
      const hostApproveRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(preLink.id)}/requests/${encodeURIComponent(pendingReq.requestId)}/decision`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({ decision: 'accept' }),
        },
      );
      assert.equal(hostApproveRes.status, 200);

      const statusRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/request-status/${encodeURIComponent(pendingReq.requestId)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.status, 'approved');
      assert.ok(statusBody.approvalToken);

      // Upload now succeeds with the host-issued approval token
      const approvedForm = new FormData();
      approvedForm.append(
        'files',
        new Blob(['approved-payload'], { type: 'text/plain' }),
        'approved.txt',
      );
      const approvedUploadRes = await fetch(
        `${url}/api/share/${encodeURIComponent(preLink.token)}/upload`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-approval': statusBody.approvalToken,
          },
          body: approvedForm,
        },
      );
      assert.equal(approvedUploadRes.status, 201);
      assert.equal(
        fs.readFileSync(
          path.join(UPLOADS_DIR, preLink.dropFolder, 'approved.txt'),
          'utf8',
        ),
        'approved-payload',
      );
    });
  });

  it('rejects symlinks under concurrent bundle validation on creation and between requests with single revocation', async () => {
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-share-sym-outside-'),
    );
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'top-secret');

    try {
      await withServer(async (url) => {
        const bundleDir = path.join(UPLOADS_DIR, 'sym-concurrent', 'sub');
        fs.mkdirSync(bundleDir, { recursive: true });
        const paths = [];
        for (let i = 0; i < 20; i++) {
          const name = `f_${String(i).padStart(2, '0')}.txt`;
          fs.writeFileSync(path.join(bundleDir, name), `safe-${i}`);
          paths.push(`sym-concurrent/sub/${name}`);
        }

        const badSymPath = path.join(bundleDir, 'injected_link.txt');
        let symlinkCreated = true;
        try {
          fs.symlinkSync(outsideSecret, badSymPath, 'file');
        } catch (err) {
          if (err.code === 'EPERM' || err.code === 'EACCES')
            symlinkCreated = false;
          else throw err;
        }
        if (!symlinkCreated) return;

        // 1. Symlink present during concurrent POST /api/share-links validation
        clearSecurityEvents();
        const blockedCreate = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            paths: [
              ...paths.slice(0, 10),
              'sym-concurrent/sub/injected_link.txt',
              ...paths.slice(10),
            ],
            expiresIn: '1h',
          }),
        });
        assert.equal(blockedCreate.status, 403);
        const blockedBody = await blockedCreate.json();
        assert.equal(
          blockedBody.error,
          'Forbidden: symbolic links are not allowed',
        );
        const createSymEvents = getSecurityEvents().filter(
          (e) => e.type === 'symlink_blocked',
        );
        assert.equal(createSymEvents.length, 1);

        // 2. Valid bundle created, accessed once, then a target is swapped with a symlink before next request
        const validCreate = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ paths, expiresIn: '1h' }),
        });
        assert.equal(validCreate.status, 201);
        const link = await validCreate.json();

        const firstMeta = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/meta`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(firstMeta.status, 200);

        // Swap item 12 with a symlink between requests
        const targetToSwap = path.join(bundleDir, 'f_12.txt');
        fs.unlinkSync(targetToSwap);
        fs.symlinkSync(outsideSecret, targetToSwap, 'file');

        clearSecurityEvents();
        const nextMeta = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/meta`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        assert.equal(nextMeta.status, 410);
        const nextBody = await nextMeta.json();
        assert.equal(nextBody.status, 'unavailable');

        const liveSymEvents = getSecurityEvents().filter(
          (e) => e.type === 'symlink_blocked',
        );
        assert.equal(liveSymEvents.length, 1);
        assert.equal(getShareLinkById(link.id).revoked, true);
      });
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('includes autoAccept in updated and pin_updated SSE status events', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'AutoAcceptSse.txt'),
        'autoAccept sse test',
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'AutoAcceptSse.txt',
          autoAccept: false,
          requirePin: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.autoAccept, false);

      const sse = await new Promise((resolve, reject) => {
        const req = http.get(
          `${url}/api/share/${encodeURIComponent(created.token)}/events`,
          {
            headers: {
              Accept: 'text/event-stream',
              'x-airbridge-simulated-peer': 'true',
            },
          },
          (res) => {
            const events = [];
            let buf = '';
            const waiters = [];
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              buf += chunk;
              const blocks = buf.split('\n\n');
              buf = blocks.pop() || '';
              for (const block of blocks) {
                const dataLine = block
                  .split('\n')
                  .find((l) => l.startsWith('data: '));
                if (dataLine) {
                  const parsed = JSON.parse(dataLine.slice(6));
                  events.push(parsed);
                  for (const w of waiters.splice(0)) w(parsed);
                }
              }
            });
            resolve({
              waitForEvent: (index) =>
                events[index]
                  ? Promise.resolve(events[index])
                  : new Promise((r) => waiters.push(r)),
              close: () => req.destroy(),
            });
          },
        );
        req.on('error', reject);
      });

      try {
        // 1. Toggle autoAccept ON -> status: 'updated' with autoAccept: true
        const updatedPromise = sse.waitForEvent(0);
        const patchOnRes = await fetch(
          `${url}/api/share-links/${encodeURIComponent(created.id)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: JSON.stringify({ autoAccept: true }),
          },
        );
        assert.equal(patchOnRes.status, 200);
        const updatedEv = await updatedPromise;
        assert.equal(updatedEv.status, 'updated');
        assert.equal(updatedEv.autoAccept, true);

        // 2. Toggle autoAccept OFF alongside a PIN update -> status: 'pin_updated' with autoAccept: false
        const pinUpdatedPromise = sse.waitForEvent(1);
        const patchPinRes = await fetch(
          `${url}/api/share-links/${encodeURIComponent(created.id)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: JSON.stringify({
              requirePin: true,
              pin: '4321',
              autoAccept: false,
            }),
          },
        );
        assert.equal(patchPinRes.status, 200);
        const pinUpdatedEv = await pinUpdatedPromise;
        assert.equal(pinUpdatedEv.status, 'pin_updated');
        assert.equal(pinUpdatedEv.requirePin, true);
        assert.equal(pinUpdatedEv.autoAccept, false);
      } finally {
        sse.close();
      }
    });
  });

  it('keeps internal share-link constants and helpers private on shareLinks and security barrel', () => {
    const shareLinksModule = require('../security/shareLinks');
    const securityBarrel = require('../security');

    const privateSymbols = [
      'EXPIRY_PRESETS_MS',
      'MAX_SSE_PER_TOKEN',
      'MAX_SSE_TOTAL',
      'PENDING_REQUEST_TTL_MS',
      'MAX_PENDING_REQUESTS_PER_LINK',
      'issueShareApprovalToken',
      'hasActiveShareDownloadLease',
    ];

    for (const symbol of privateSymbols) {
      assert.strictEqual(
        shareLinksModule[symbol],
        undefined,
        `Expected shareLinks.${symbol} to be undefined`,
      );
      assert.strictEqual(
        securityBarrel[symbol],
        undefined,
        `Expected security.${symbol} to be undefined`,
      );
      assert.equal(Object.hasOwn(shareLinksModule, symbol), false);
      assert.equal(Object.hasOwn(securityBarrel, symbol), false);
    }

    const expectedPublicSymbols = [
      'MAX_ACTIVE_LINKS',
      'MAX_ACTIVE_LINKS_PER_CLIENT',
      'MAX_SSE_PER_IP',
      'normalizeCanonicalRelPath',
      'createShareLink',
      'updateShareLink',
      'getShareLinkById',
      'resolveShareToken',
      'verifyShareLinkPin',
      'issueSharePinAccessToken',
      'verifySharePinAccessToken',
      'verifyShareApprovalToken',
      'normalizeShareUploadManifest',
      'claimShareUploadApproval',
      'createShareAccessRequest',
      'getShareAccessRequestStatus',
      'decideShareAccessRequest',
      'consumeShareDownload',
      'consumeShareUpload',
      'beginShareDownload',
      'finishShareDownload',
      'requestEphemeralPurge',
      'isPathReferencedByOtherActiveShareLink',
      'revokeShareLink',
      'invalidateShareLinksForPath',
      'invalidateShareLinksForPaths',
      'migrateShareLinksForPath',
      'listShareLinks',
      'serializeShareLinkForOwner',
      'clearShareLinks',
      'setShareLinksChangeListener',
      'emitShareLinksChanged',
      'subscribeShareLinkSse',
      'notifyShareLinkSubscribers',
      'writeSseStatusEvent',
    ];

    assert.deepStrictEqual(
      Object.keys(shareLinksModule).sort(),
      [...expectedPublicSymbols].sort(),
    );
    for (const symbol of expectedPublicSymbols) {
      assert.notStrictEqual(
        shareLinksModule[symbol],
        undefined,
        `Expected shareLinks.${symbol} to be exported`,
      );
      assert.strictEqual(
        securityBarrel[symbol],
        shareLinksModule[symbol],
        `Expected security.${symbol} to match shareLinks.${symbol}`,
      );
    }
  });

  it('skips live target filesystem checks during request-status polling while enforcing PIN, expiry, and revocation', async () => {
    await withServer(async (url) => {
      const bundleDir = path.join(UPLOADS_DIR, 'status-poll-bundle', 'nested');
      fs.mkdirSync(bundleDir, { recursive: true });
      const bundlePaths = [];
      for (let i = 0; i < 10; i++) {
        const relPath = `status-poll-bundle/nested/item_${i}.txt`;
        fs.writeFileSync(path.join(UPLOADS_DIR, relPath), `payload-${i}`);
        bundlePaths.push(relPath);
      }

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: bundlePaths,
          expiresIn: '1h',
          requirePin: true,
          pin: '2468',
          autoAccept: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Verify initial PIN to obtain a PIN access grant
      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '2468' }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();
      assert.ok(accessToken);

      // Submit an approval request
      const reqAccessRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
          body: JSON.stringify({ action: 'download' }),
        },
      );
      assert.equal(reqAccessRes.status, 202);
      const pendingReq = await reqAccessRes.json();
      assert.equal(pendingReq.status, 'pending');

      const statusUrl = `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(pendingReq.requestId)}`;

      const origLstat = fs.promises.lstat;
      const origRealpath = fs.promises.realpath;
      const origRealpathNative = fs.realpath.native;
      let lstatCount = 0;
      let realpathCount = 0;

      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        return origLstat.apply(fs.promises, args);
      };
      fs.promises.realpath = async (...args) => {
        realpathCount += 1;
        return origRealpath.apply(fs.promises, args);
      };
      fs.realpath.native = (...args) => {
        realpathCount += 1;
        return origRealpathNative.apply(fs.realpath, args);
      };

      try {
        // 1. Valid status poll performs zero filesystem lstat/realpath calls
        lstatCount = 0;
        realpathCount = 0;
        const pollRes = await fetch(statusUrl, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
        });
        assert.equal(pollRes.status, 200);
        const pollBody = await pollRes.json();
        assert.equal(pollBody.status, 'pending');
        assert.equal(
          lstatCount,
          0,
          `Expected 0 lstat calls during request-status poll, got ${lstatCount}`,
        );
        assert.equal(
          realpathCount,
          0,
          `Expected 0 realpath calls during request-status poll, got ${realpathCount}`,
        );

        // 2. Missing PIN grant is still rejected with 401 and zero filesystem calls
        lstatCount = 0;
        realpathCount = 0;
        const missingPinRes = await fetch(statusUrl, {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        });
        assert.equal(missingPinRes.status, 401);
        const missingPinBody = await missingPinRes.json();
        assert.equal(missingPinBody.requirePin, true);
        assert.equal(lstatCount, 0);
        assert.equal(realpathCount, 0);

        // 3. Rotating PIN invalidates old PIN grant; new PIN grant works with zero filesystem calls
        const rotateRes = await fetch(
          `${url}/api/share-links/${encodeURIComponent(created.id)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: JSON.stringify({ requirePin: true, pin: '9753' }),
          },
        );
        assert.equal(rotateRes.status, 200);

        lstatCount = 0;
        realpathCount = 0;
        const stalePinRes = await fetch(statusUrl, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
        });
        assert.equal(stalePinRes.status, 401);
        assert.equal(lstatCount, 0);
        assert.equal(realpathCount, 0);

        const reVerifyRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': 'true',
            },
            body: JSON.stringify({ pin: '9753' }),
          },
        );
        assert.equal(reVerifyRes.status, 200);
        const { accessToken: rotatedAccessToken } = await reVerifyRes.json();

        lstatCount = 0;
        realpathCount = 0;
        const rotatedPollRes = await fetch(statusUrl, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': rotatedAccessToken,
          },
        });
        assert.equal(rotatedPollRes.status, 200);
        assert.equal((await rotatedPollRes.json()).status, 'pending');
        assert.equal(lstatCount, 0);
        assert.equal(realpathCount, 0);

        // 4. Expired link is rejected with 410 and zero filesystem calls
        const linkRec = getShareLinkById(created.id);
        const savedExpiresAt = linkRec.expiresAt;
        linkRec.expiresAt = Date.now() - 1000;

        lstatCount = 0;
        realpathCount = 0;
        const expiredPollRes = await fetch(statusUrl, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': rotatedAccessToken,
          },
        });
        assert.equal(expiredPollRes.status, 410);
        assert.equal((await expiredPollRes.json()).status, 'expired');
        assert.equal(lstatCount, 0);
        assert.equal(realpathCount, 0);

        // Restore expiry so we can verify revocation on a fresh live link
        linkRec.expiresAt = savedExpiresAt;
        linkRec.revoked = false;

        // 5. Revoked link is rejected with 410 and zero filesystem calls
        const revokeRes = await fetch(
          `${url}/api/share-links/${encodeURIComponent(created.id)}`,
          {
            method: 'DELETE',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        assert.equal(revokeRes.status, 200);

        lstatCount = 0;
        realpathCount = 0;
        const revokedPollRes = await fetch(statusUrl, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': rotatedAccessToken,
          },
        });
        assert.equal(revokedPollRes.status, 410);
        assert.equal((await revokedPollRes.json()).status, 'revoked');
        assert.equal(lstatCount, 0);
        assert.equal(realpathCount, 0);
      } finally {
        fs.promises.lstat = origLstat;
        fs.promises.realpath = origRealpath;
        fs.realpath.native = origRealpathNative;
      }
    });
  });

  it('batches share-link invalidation into a single share_links_updated broadcast on targeted multi-file POST /api/upload', async () => {
    const file1 = 'targeted_batch_1.txt';
    const file2 = 'targeted_batch_2.txt';
    const skipFile = 'targeted_batch_skip.txt';
    const otherFile = 'targeted_batch_other.txt';

    for (const name of [file1, file2, skipFile, otherFile]) {
      fs.writeFileSync(path.join(UPLOADS_DIR, name), `initial-${name}`);
    }

    const state = stateStore.getState();
    const prevCollisionPolicy = state.roomSettings.collisionPolicy;

    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
    );
    const invalidatedEvents = [];

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (
            msg.type === 'share_links_updated' &&
            msg.action === 'invalidated'
          ) {
            invalidatedEvents.push(msg);
          }
        } catch {}
      });

      const link1 = createShareLink({
        relPath: file1,
        isDirectory: false,
        createdBy: { isHost: true },
      });
      const link2 = createShareLink({
        relPath: file2,
        isDirectory: false,
        createdBy: { isHost: true },
      });
      const bundleLink = createShareLink({
        relPath: file1,
        name: 'targeted-upload-bundle',
        isDirectory: false,
        items: [
          { relPath: file1, name: file1, isDirectory: false, size: 12 },
          { relPath: otherFile, name: otherFile, isDirectory: false, size: 12 },
        ],
        createdBy: { isHost: true },
      });
      const skipLink = createShareLink({
        relPath: skipFile,
        isDirectory: false,
        createdBy: { isHost: true },
      });
      const otherLink = createShareLink({
        relPath: otherFile,
        isDirectory: false,
        createdBy: { isHost: true },
      });

      // Upload two targeted files overwriting existing linked files -> all matching links revoked, 1 broadcast
      state.roomSettings.collisionPolicy = 'overwrite';
      const form = new FormData();
      form.append('recipients', JSON.stringify(['peer_target_batch']));
      form.append(
        'files',
        new Blob(['updated-1'], { type: 'text/plain' }),
        file1,
      );
      form.append(
        'files',
        new Blob(['updated-2'], { type: 'text/plain' }),
        file2,
      );

      const uploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: form,
      });
      assert.equal(uploadRes.status, 200);
      const uploadBody = await uploadRes.json();
      assert.equal(uploadBody.files.length, 2);

      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(getShareLinkById(link1.id).revoked, true);
      assert.equal(getShareLinkById(link2.id).revoked, true);
      assert.equal(getShareLinkById(bundleLink.id).revoked, true);
      assert.equal(getShareLinkById(skipLink.id).revoked, false);
      assert.equal(getShareLinkById(otherLink.id).revoked, false);
      assert.equal(
        invalidatedEvents.length,
        1,
        `Expected 1 batched share_links_updated event for targeted upload, got ${invalidatedEvents.length}`,
      );

      // Upload skipped by collisionPolicy=skip -> link remains active and 0 additional broadcasts
      state.roomSettings.collisionPolicy = 'skip';
      const skipForm = new FormData();
      skipForm.append('recipients', JSON.stringify(['peer_target_batch']));
      skipForm.append(
        'files',
        new Blob(['should-skip'], { type: 'text/plain' }),
        skipFile,
      );

      const skipRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: skipForm,
      });
      assert.equal(skipRes.status, 200);
      const skipBody = await skipRes.json();
      assert.equal(skipBody.files.length, 0);
      assert.equal(skipBody.skippedFiles.length, 1);

      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(getShareLinkById(skipLink.id).revoked, false);
      assert.equal(invalidatedEvents.length, 1);
    } finally {
      state.roomSettings.collisionPolicy = prevCollisionPolicy;
      ws.close();
      await new Promise((resolve) => mainServer.close(resolve));
      for (const name of [file1, file2, skipFile, otherFile]) {
        try {
          fs.unlinkSync(path.join(UPLOADS_DIR, name));
        } catch {}
      }
    }
  });

  it('parallelizes multi-file Receive-via-Link upload canonicalization with shared realRoot and verifiedDirs while preserving order', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'ParallelDrop',
          expiresIn: '1h',
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      const fileCount = 24;
      const subdirs = ['grpA/leaf', 'grpB/leaf', 'grpC/leaf'];
      const relPaths = [];
      const form = new FormData();
      for (let i = 0; i < fileCount; i++) {
        const rel = `${subdirs[i % subdirs.length]}/item_${String(i).padStart(2, '0')}.txt`;
        relPaths.push(rel);
      }
      form.append('paths', JSON.stringify(relPaths));
      for (let i = 0; i < fileCount; i++) {
        form.append(
          'files',
          new Blob([`payload-${i}`], { type: 'text/plain' }),
          `item_${String(i).padStart(2, '0')}.txt`,
        );
      }

      const origLstat = fs.promises.lstat;
      const origRealpath = fs.promises.realpath;
      const origRealpathNative = fs.realpath.native;
      let lstatCount = 0;
      let realpathCount = 0;
      let inFlightLstat = 0;
      let maxInFlightLstat = 0;

      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        inFlightLstat += 1;
        if (inFlightLstat > maxInFlightLstat) maxInFlightLstat = inFlightLstat;
        try {
          await new Promise((resolve) => setTimeout(resolve, 4));
          return await origLstat(...args);
        } finally {
          inFlightLstat -= 1;
        }
      };
      fs.promises.realpath = async (...args) => {
        realpathCount += 1;
        return origRealpath(...args);
      };
      fs.realpath.native = (...args) => {
        realpathCount += 1;
        return origRealpathNative(...args);
      };

      try {
        const uploadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': 'true' },
            body: form,
          },
        );
        assert.equal(uploadRes.status, 201);
        const body = await uploadRes.json();
        assert.equal(body.files.length, fileCount);
        assert.deepEqual(
          body.files.map((f) => f.name),
          relPaths.map((rel) => path.basename(rel)),
        );
        for (let i = 0; i < relPaths.length; i++) {
          assert.equal(
            fs.readFileSync(
              path.join(UPLOADS_DIR, created.dropFolder, relPaths[i]),
              'utf8',
            ),
            `payload-${i}`,
          );
        }

        // Shared realRoot resolves ROOT once + 1 realpath per uploaded file (25 vs 48 unoptimized)
        assert.equal(
          realpathCount,
          fileCount + 1,
          `Expected ${fileCount + 1} realpath calls, got ${realpathCount}`,
        );
        // 1 dropDir pre-check + 7 unique dirs (dropFolder + 3 grp + 3 leaf) + 24 leaf files = 32 lstats (vs 97 unoptimized)
        assert.ok(
          lstatCount <= 36,
          `Expected deduplicated upload lstat calls <= 36, got ${lstatCount}`,
        );
        assert.ok(
          maxInFlightLstat > 1,
          `Expected parallel upload canonicalization, maxInFlightLstat=${maxInFlightLstat}`,
        );
        assert.ok(
          maxInFlightLstat <= 16,
          `Expected bounded concurrency <= 16, got ${maxInFlightLstat}`,
        );
      } finally {
        fs.promises.lstat = origLstat;
        fs.promises.realpath = origRealpath;
        fs.realpath.native = origRealpathNative;
      }
    });
  });

  it('cleans up uploaded files once and returns the first 403 error in upload order when parallel Receive-via-Link checks fail', async () => {
    await withServer(async (url) => {
      // Scenario 1: Symlink failure in a multi-file batch cleans up all uploaded files once
      const symLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'SymCleanupDrop',
          expiresIn: '1h',
          autoAccept: true,
        }),
      });
      assert.equal(symLinkRes.status, 201);
      const symLink = await symLinkRes.json();

      const symForm = new FormData();
      symForm.append(
        'files',
        new Blob(['ok-0'], { type: 'text/plain' }),
        'ok_0.txt',
      );
      symForm.append(
        'files',
        new Blob(['bad-1'], { type: 'text/plain' }),
        'bad_sym_1.txt',
      );
      symForm.append(
        'files',
        new Blob(['bad-2'], { type: 'text/plain' }),
        'bad_sym_2.txt',
      );

      const origLstat = fs.promises.lstat;
      const origUnlink = fs.promises.unlink;
      const origRealpathNative = fs.realpath.native;
      const unlinkedPaths = [];

      fs.promises.lstat = async (targetPath, ...rest) => {
        const st = await origLstat(targetPath, ...rest);
        if (
          typeof targetPath === 'string' &&
          path.basename(targetPath).startsWith('bad_sym_')
        ) {
          return {
            ...st,
            isSymbolicLink: () => true,
            isDirectory: () => false,
            isFile: () => false,
          };
        }
        return st;
      };
      fs.promises.unlink = async (targetPath, ...rest) => {
        unlinkedPaths.push(path.resolve(targetPath));
        return origUnlink(targetPath, ...rest);
      };

      try {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(symLink.token)}/upload`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': 'true' },
            body: symForm,
          },
        );
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(body.error, 'Forbidden: symbolic links are not allowed');
        assert.equal(
          unlinkedPaths.length,
          3,
          'Expected cleanupUploadedFiles() to unlink each uploaded file exactly once',
        );
        assert.equal(new Set(unlinkedPaths).size, 3);
        for (const name of ['ok_0.txt', 'bad_sym_1.txt', 'bad_sym_2.txt']) {
          assert.equal(
            fs.existsSync(path.join(UPLOADS_DIR, symLink.dropFolder, name)),
            false,
          );
        }
      } finally {
        fs.promises.lstat = origLstat;
        fs.promises.unlink = origUnlink;
      }

      // Scenario 2: Earlier hidden-segment error wins over faster-settling later symlink error in req.files order
      const hiddenLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'HiddenOrderDrop',
          expiresIn: '1h',
          autoAccept: true,
        }),
      });
      assert.equal(hiddenLinkRes.status, 201);
      const hiddenLink = await hiddenLinkRes.json();

      const orderForm = new FormData();
      orderForm.append(
        'files',
        new Blob(['ok'], { type: 'text/plain' }),
        'ok_first.txt',
      );
      orderForm.append(
        'files',
        new Blob(['hidden'], { type: 'text/plain' }),
        'slow_hidden.txt',
      );
      orderForm.append(
        'files',
        new Blob(['sym'], { type: 'text/plain' }),
        'fast_sym.txt',
      );

      const realUploadsRoot = fs.realpathSync.native(UPLOADS_DIR);
      const orderUnlinks = [];

      fs.promises.lstat = async (targetPath, ...rest) => {
        const base =
          typeof targetPath === 'string' ? path.basename(targetPath) : '';
        if (base === 'slow_hidden.txt') {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const st = await origLstat(targetPath, ...rest);
        if (base === 'fast_sym.txt') {
          return {
            ...st,
            isSymbolicLink: () => true,
            isDirectory: () => false,
            isFile: () => false,
          };
        }
        return st;
      };
      fs.realpath.native = (targetPath, cb) => {
        if (
          typeof targetPath === 'string' &&
          path.basename(targetPath) === 'slow_hidden.txt'
        ) {
          return process.nextTick(() =>
            cb(
              null,
              path.join(
                realUploadsRoot,
                hiddenLink.dropFolder,
                '.hidden_dir',
                'slow_hidden.txt',
              ),
            ),
          );
        }
        return origRealpathNative(targetPath, cb);
      };
      fs.promises.unlink = async (targetPath, ...rest) => {
        orderUnlinks.push(path.resolve(targetPath));
        return origUnlink(targetPath, ...rest);
      };

      try {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(hiddenLink.token)}/upload`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': 'true' },
            body: orderForm,
          },
        );
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(
          body.error,
          'Forbidden: hidden dot-prefixed paths are not allowed',
        );
        assert.equal(
          orderUnlinks.length,
          3,
          'Expected single cleanup pass for all 3 files',
        );
        for (const name of [
          'ok_first.txt',
          'slow_hidden.txt',
          'fast_sym.txt',
        ]) {
          assert.equal(
            fs.existsSync(path.join(UPLOADS_DIR, hiddenLink.dropFolder, name)),
            false,
          );
        }
      } finally {
        fs.promises.lstat = origLstat;
        fs.realpath.native = origRealpathNative;
        fs.promises.unlink = origUnlink;
      }
    });
  });

  it('resolves multi-folder bundle metadata and downloads with bounded concurrency while preserving order and skipping symlinks', async () => {
    const express = require('express');
    const {
      createShareLinksManagementRouter,
      createShareLinksPublicRouter,
    } = require('../routes/shareLinks');
    const { collectArchiveEntriesAsync } = require('../lib/fastZip');

    const bundleRoot = path.join(UPLOADS_DIR, 'parallel-bundle-check');
    const folderCount = 20;
    const bundlePaths = [];
    const expectedArchiveOrder = [];

    for (let i = 0; i < folderCount; i++) {
      const folderRel = `parallel-bundle-check/folder_${String(i).padStart(2, '0')}`;
      const folderAbs = path.join(UPLOADS_DIR, folderRel);
      fs.mkdirSync(path.join(folderAbs, 'nested'), { recursive: true });
      const fileA = path.join(folderAbs, 'nested', 'a.txt');
      const fileB = path.join(folderAbs, 'nested', 'b.txt');
      fs.writeFileSync(fileA, `folder-${i}-a`);
      fs.writeFileSync(fileB, `folder-${i}-b`);
      bundlePaths.push(folderRel);
      expectedArchiveOrder.push(
        `${folderRel}/nested/a.txt`,
        `${folderRel}/nested/b.txt`,
      );
    }
    const standaloneRel = 'parallel-bundle-check/standalone.txt';
    fs.writeFileSync(path.join(UPLOADS_DIR, standaloneRel), 'standalone-body');
    bundlePaths.push(standaloneRel);
    expectedArchiveOrder.push(standaloneRel);

    // Mark one nested file as restricted targeted to ensure excludeTargeted filtering stays intact
    stateStore.setTargetedFile('parallel-bundle-check/folder_00/nested/b.txt', {
      recipientIds: ['dev_private_only'],
      maxDownloads: null,
      downloadCount: 0,
      expiresAt: null,
    });

    let statsInFlight = 0;
    let maxStatsInFlight = 0;
    let injectSymlinkPath = null;

    const trackedGetDirectoryStatsAsync = async (dirPath) => {
      statsInFlight += 1;
      if (statsInFlight > maxStatsInFlight) maxStatsInFlight = statsInFlight;
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const entries = await collectArchiveEntriesAsync(dirPath, '');
        entries.sort((a, b) => a.archiveName.localeCompare(b.archiveName));
        if (
          injectSymlinkPath &&
          dirPath === path.dirname(path.dirname(injectSymlinkPath))
        ) {
          entries.push({
            fullPath: injectSymlinkPath,
            archiveName: 'nested/evil_sym.txt',
            relFromUploads: path
              .relative(UPLOADS_DIR, injectSymlinkPath)
              .replace(/\\/g, '/'),
            size: 6,
            mtimeMs: Date.now(),
          });
        }
        let totalBytes = 0;
        for (const entry of entries) {
          totalBytes += entry.size;
        }
        return { totalBytes, count: entries.length, entries };
      } finally {
        statsInFlight -= 1;
      }
    };

    let capturedExplicitEntries = null;
    const customApp = express();
    customApp.use(express.json());
    customApp.use(
      '/api/share-links',
      createShareLinksManagementRouter({
        UPLOADS_DIR,
        stateStore,
        getDirectoryStatsAsync: trackedGetDirectoryStatsAsync,
      }),
    );
    customApp.use(
      '/api/share',
      createShareLinksPublicRouter({
        UPLOADS_DIR,
        stateStore,
        getDirectoryStatsAsync: trackedGetDirectoryStatsAsync,
        streamScopedBundleZip: (req, res, explicitEntries) => {
          capturedExplicitEntries = explicitEntries;
          return res
            .status(200)
            .json({ entries: explicitEntries.map((e) => e.archiveName) });
        },
      }),
    );

    const customServer = http.createServer(customApp);
    await new Promise((resolve) =>
      customServer.listen(0, '127.0.0.1', resolve),
    );
    const url = `http://127.0.0.1:${customServer.address().port}`;

    try {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: bundlePaths,
          expiresIn: '1h',
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // 1. GET /meta resolves folder stats in parallel with bounded concurrency (<= 16) and preserves order
      statsInFlight = 0;
      maxStatsInFlight = 0;
      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/meta`,
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.ok(
        maxStatsInFlight > 1,
        `Expected parallel /meta folder stats, got maxStatsInFlight=${maxStatsInFlight}`,
      );
      assert.ok(
        maxStatsInFlight <= 16,
        `Expected /meta folder stats concurrency <= 16, got ${maxStatsInFlight}`,
      );
      assert.equal(meta.items.length, bundlePaths.length);
      assert.deepEqual(
        meta.items.map((item) => item.index),
        bundlePaths.map((_, idx) => idx),
      );
      assert.deepEqual(
        meta.items.map((item) => item.name),
        bundlePaths.map((p) => path.basename(p)),
      );
      assert.equal(
        meta.items[0].fileCount,
        1,
        'Expected targeted file in folder_00 to be excluded from meta',
      );
      assert.equal(meta.items[1].fileCount, 2);
      assert.equal(meta.items[folderCount].fileCount, null);
      assert.equal(meta.fileCount, folderCount * 2 - 1 + 1);

      // 2. GET /download resolves folder stats and flat safety checks with bounded concurrency (<= 16),
      // preserves exact archive entry order, excludes targeted files, and skips unsafe symlinks
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-bundle-sym-'),
      );
      const outsideSecret = path.join(outsideDir, 'outside.txt');
      fs.writeFileSync(outsideSecret, 'secret');
      const symlinkFile = path.join(
        UPLOADS_DIR,
        'parallel-bundle-check',
        'folder_01',
        'nested',
        'evil_sym.txt',
      );
      let symlinkCreated = true;
      try {
        fs.symlinkSync(outsideSecret, symlinkFile, 'file');
        injectSymlinkPath = symlinkFile;
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES')
          symlinkCreated = false;
        else throw err;
      }

      const origLstat = fs.promises.lstat;
      let lstatInFlight = 0;
      let maxLstatInFlight = 0;
      fs.promises.lstat = async (...args) => {
        const trackSafetyPass = statsInFlight === 0;
        if (trackSafetyPass) {
          lstatInFlight += 1;
          if (lstatInFlight > maxLstatInFlight)
            maxLstatInFlight = lstatInFlight;
        }
        try {
          if (trackSafetyPass) {
            await new Promise((resolve) => setTimeout(resolve, 4));
          }
          return await origLstat(...args);
        } finally {
          if (trackSafetyPass) {
            lstatInFlight -= 1;
          }
        }
      };

      statsInFlight = 0;
      maxStatsInFlight = 0;
      capturedExplicitEntries = null;
      try {
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        );
        assert.equal(dlRes.status, 200);
        const dlBody = await dlRes.json();

        assert.ok(
          maxStatsInFlight > 1,
          `Expected parallel /download folder stats, got maxStatsInFlight=${maxStatsInFlight}`,
        );
        assert.ok(
          maxStatsInFlight <= 16,
          `Expected /download folder stats concurrency <= 16, got ${maxStatsInFlight}`,
        );
        assert.ok(
          maxLstatInFlight > 1,
          `Expected parallel /download safety checks, got maxLstatInFlight=${maxLstatInFlight}`,
        );
        assert.ok(
          maxLstatInFlight <= 16,
          `Expected flat safety check concurrency <= 16, got ${maxLstatInFlight}`,
        );

        const filteredExpected = expectedArchiveOrder.filter(
          (p) => p !== 'parallel-bundle-check/folder_00/nested/b.txt',
        );
        assert.ok(Array.isArray(capturedExplicitEntries));
        assert.deepEqual(dlBody.entries, filteredExpected);
        assert.ok(
          !dlBody.entries.includes(
            'parallel-bundle-check/folder_00/nested/b.txt',
          ),
        );
        if (symlinkCreated) {
          assert.ok(
            !dlBody.entries.some((name) => name.includes('evil_sym.txt')),
          );
        }
      } finally {
        fs.promises.lstat = origLstat;
        try {
          fs.rmSync(outsideDir, { recursive: true, force: true });
        } catch {}
      }
    } finally {
      await new Promise((resolve) => customServer.close(resolve));
      try {
        fs.rmSync(bundleRoot, { recursive: true, force: true });
      } catch {}
    }
  });

  it('rejects empty or invalid upload manifests on POST /api/share/:token/request-access', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          name: 'ManifestValidationDrop',
          expiresIn: '1h',
          singleUse: false,
          autoAccept: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      const invalidPayloads = [
        {},
        { fileNames: [], totalSize: 0 },
        { fileNames: ['../escape.txt'], totalSize: 5 },
        { fileNames: ['.env'], totalSize: 5 },
        { fileNames: ['/etc/passwd'], totalSize: 5 },
        { fileNames: ['a.txt'], fileCount: 2, totalSize: 5 },
        { fileNames: ['a.txt'], totalSize: -1 },
        { fileNames: ['a.txt'], totalSize: 1.5 },
        { fileNames: ['a.txt'] },
        {
          fileNames: Array.from({ length: 201 }, (_, i) => `f_${i}.txt`),
          totalSize: 201,
        },
      ];

      for (const payload of invalidPayloads) {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': 'true',
            },
            body: JSON.stringify(payload),
          },
        );
        assert.equal(
          res.status,
          400,
          `Expected 400 for invalid manifest payload ${JSON.stringify(payload).slice(0, 80)}, got ${res.status}`,
        );
      }
    });
  });

  it('binds Receive-via-Link upload approval tokens to exact manifest and single use under autoAccept: false and requireReceiveReview: true', async () => {
    await withServer(async (url) => {
      const hostHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerJsonHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
      };

      async function requestAndApprove(link, manifestBody) {
        const reqRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/request-access`,
          {
            method: 'POST',
            headers: peerJsonHeaders,
            body: JSON.stringify(manifestBody),
          },
        );
        assert.equal(reqRes.status, 202);
        const reqBody = await reqRes.json();
        assert.equal(reqBody.status, 'pending');

        const approveRes = await fetch(
          `${url}/api/share-links/${encodeURIComponent(link.id)}/requests/${encodeURIComponent(reqBody.requestId)}/decision`,
          {
            method: 'POST',
            headers: hostHeaders,
            body: JSON.stringify({ decision: 'accept' }),
          },
        );
        assert.equal(approveRes.status, 200);

        const statusRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/request-status/${encodeURIComponent(reqBody.requestId)}`,
          { headers: { 'x-airbridge-simulated-peer': 'true' } },
        );
        assert.equal(statusRes.status, 200);
        const statusBody = await statusRes.json();
        assert.equal(statusBody.status, 'approved');
        assert.ok(statusBody.approvalToken);
        return {
          requestId: reqBody.requestId,
          approvalToken: statusBody.approvalToken,
        };
      }

      for (const requireReceiveReview of [false, true]) {
        stateStore.getState().roomSettings.requireReceiveReview =
          requireReceiveReview;

        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({
            mode: 'receive',
            name: requireReceiveReview
              ? 'ReviewBoundDrop'
              : 'AutoAcceptFalseBoundDrop',
            expiresIn: '1h',
            singleUse: false,
            autoAccept: false,
          }),
        });
        assert.equal(createRes.status, 201);
        const link = await createRes.json();
        const dropDir = path.join(UPLOADS_DIR, link.dropFolder);

        // 1. Approved manifest upload (including nested path) succeeds once, then replay is rejected with 403
        const { approvalToken: validToken } = await requestAndApprove(link, {
          fileNames: ['nested/approved.txt', 'second.txt'],
          fileCount: 2,
          totalSize: 11,
        });

        const validForm = new FormData();
        validForm.append(
          'paths',
          JSON.stringify(['nested/approved.txt', 'second.txt']),
        );
        validForm.append(
          'files',
          new Blob(['hello'], { type: 'text/plain' }),
          'approved.txt',
        );
        validForm.append(
          'files',
          new Blob(['world!'], { type: 'text/plain' }),
          'second.txt',
        );

        const okUpload = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': validToken,
            },
            body: validForm,
          },
        );
        assert.equal(okUpload.status, 201);
        assert.equal(
          fs.readFileSync(path.join(dropDir, 'nested', 'approved.txt'), 'utf8'),
          'hello',
        );
        assert.equal(
          fs.readFileSync(path.join(dropDir, 'second.txt'), 'utf8'),
          'world!',
        );

        // Replay of the same approvalToken on a non-single-use receive link must be rejected with 403
        const replayForm = new FormData();
        replayForm.append(
          'paths',
          JSON.stringify(['nested/approved.txt', 'second.txt']),
        );
        replayForm.append(
          'files',
          new Blob(['hello'], { type: 'text/plain' }),
          'approved.txt',
        );
        replayForm.append(
          'files',
          new Blob(['world!'], { type: 'text/plain' }),
          'second.txt',
        );

        const replayRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': validToken,
            },
            body: replayForm,
          },
        );
        assert.equal(replayRes.status, 403);

        // 2. Manifest bypass (mismatched filenames + extra files + larger size) and subsequent replay both return 403 and write no files
        const { approvalToken: bypassToken } = await requestAndApprove(link, {
          fileNames: ['only-approved.txt'],
          fileCount: 1,
          totalSize: 5,
        });

        const formA = new FormData();
        formA.append(
          'files',
          new Blob(['a'.repeat(100)], { type: 'text/plain' }),
          'unapproved-a.txt',
        );
        formA.append(
          'files',
          new Blob(['b'.repeat(100)], { type: 'text/plain' }),
          'unapproved-b.txt',
        );
        const uploadResA = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': bypassToken,
            },
            body: formA,
          },
        );
        assert.equal(uploadResA.status, 403);

        const formB = new FormData();
        formB.append(
          'files',
          new Blob(['r'.repeat(64)], { type: 'text/plain' }),
          'replay.txt',
        );
        const uploadResB = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': bypassToken,
            },
            body: formB,
          },
        );
        assert.equal(uploadResB.status, 403);
        assert.equal(
          fs.existsSync(path.join(dropDir, 'unapproved-a.txt')),
          false,
        );
        assert.equal(
          fs.existsSync(path.join(dropDir, 'unapproved-b.txt')),
          false,
        );
        assert.equal(fs.existsSync(path.join(dropDir, 'replay.txt')), false);

        // 3. Matching filename with larger byte size is rejected with 403 and leaves no file on disk
        const { approvalToken: oversizedToken } = await requestAndApprove(
          link,
          {
            fileNames: ['sized.txt'],
            fileCount: 1,
            totalSize: 5,
          },
        );
        const oversizedForm = new FormData();
        oversizedForm.append(
          'files',
          new Blob(['1234567890'], { type: 'text/plain' }),
          'sized.txt',
        );
        const oversizedRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': oversizedToken,
            },
            body: oversizedForm,
          },
        );
        assert.equal(oversizedRes.status, 403);
        assert.equal(fs.existsSync(path.join(dropDir, 'sized.txt')), false);

        // 4. Multi-file upload where each file fits totalSize individually but combined size exceeds totalSize is rejected and cleaned up
        const { approvalToken: combinedToken } = await requestAndApprove(link, {
          fileNames: ['part1.txt', 'part2.txt'],
          fileCount: 2,
          totalSize: 10,
        });
        const combinedForm = new FormData();
        combinedForm.append(
          'files',
          new Blob(['12345678'], { type: 'text/plain' }),
          'part1.txt',
        );
        combinedForm.append(
          'files',
          new Blob(['12345678'], { type: 'text/plain' }),
          'part2.txt',
        );
        const combinedRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': combinedToken,
            },
            body: combinedForm,
          },
        );
        assert.equal(combinedRes.status, 403);
        assert.equal(fs.existsSync(path.join(dropDir, 'part1.txt')), false);
        assert.equal(fs.existsSync(path.join(dropDir, 'part2.txt')), false);

        // 5. Concurrent uploads presenting the same approvalToken allow only one to succeed
        const { approvalToken: raceToken } = await requestAndApprove(link, {
          fileNames: ['race.txt'],
          fileCount: 1,
          totalSize: 8,
        });
        const makeRaceForm = () => {
          const f = new FormData();
          f.append(
            'files',
            new Blob(['race-123'], { type: 'text/plain' }),
            'race.txt',
          );
          return f;
        };
        const [race1, race2] = await Promise.all([
          fetch(`${url}/api/share/${encodeURIComponent(link.token)}/upload`, {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': raceToken,
            },
            body: makeRaceForm(),
          }),
          fetch(`${url}/api/share/${encodeURIComponent(link.token)}/upload`, {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': raceToken,
            },
            body: makeRaceForm(),
          }),
        ]);
        const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
        assert.deepEqual(raceStatuses, [201, 403]);

        // 6. Approved, unconsumed request is NOT pruned after 2 minutes while still within 5-minute approval grant TTL
        const { requestId: agedReqId, approvalToken: agedToken } =
          await requestAndApprove(link, {
            fileNames: ['after-two-min.txt'],
            fileCount: 1,
            totalSize: 7,
          });
        const linkRec = getShareLinkById(link.id);
        const agedRec = linkRec.pendingRequests.get(agedReqId);
        assert.ok(agedRec);
        // Simulate 3 minutes elapsed since decision (> 2m PENDING_REQUEST_TTL_MS, < 5m SHARE_APPROVAL_GRANT_TTL_MS)
        agedRec.decidedAt = Date.now() - 3 * 60 * 1000;
        agedRec.createdAt = Date.now() - 3 * 60 * 1000;

        // Trigger pruning via another request-access call
        const triggerPruneRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/request-access`,
          {
            method: 'POST',
            headers: peerJsonHeaders,
            body: JSON.stringify({ fileNames: ['other.txt'], totalSize: 1 }),
          },
        );
        assert.equal(triggerPruneRes.status, 202);
        assert.ok(
          linkRec.pendingRequests.has(agedReqId),
          'Approved unconsumed grant must not be pruned before grant TTL',
        );

        const agedForm = new FormData();
        agedForm.append(
          'files',
          new Blob(['stillok'], { type: 'text/plain' }),
          'after-two-min.txt',
        );
        const agedUploadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': agedToken,
            },
            body: agedForm,
          },
        );
        assert.equal(agedUploadRes.status, 201);
        assert.equal(
          fs.readFileSync(path.join(dropDir, 'after-two-min.txt'), 'utf8'),
          'stillok',
        );

        // 7. Empty multipart upload with an approvalToken fails manifest verification (403) and consumes the token
        const { approvalToken: emptyToken } = await requestAndApprove(link, {
          fileNames: ['empty-check.txt'],
          fileCount: 1,
          totalSize: 5,
        });
        const emptyUploadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': emptyToken,
            },
            body: new FormData(),
          },
        );
        assert.equal(emptyUploadRes.status, 403);
        const replayAfterEmptyForm = new FormData();
        replayAfterEmptyForm.append(
          'files',
          new Blob(['hello'], { type: 'text/plain' }),
          'empty-check.txt',
        );
        const replayAfterEmptyRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/upload`,
          {
            method: 'POST',
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-share-approval': emptyToken,
            },
            body: replayAfterEmptyForm,
          },
        );
        assert.equal(replayAfterEmptyRes.status, 403);
        assert.equal(
          fs.existsSync(path.join(dropDir, 'empty-check.txt')),
          false,
        );
      }
    });
  });

  it('unlinks partial files and preserves single-use receive links when a guest aborts an upload mid-stream', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          expiresIn: '1h',
          requirePin: false,
          singleUse: true,
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      const linkRec = getShareLinkById(created.id);
      assert.ok(linkRec && linkRec.dropFolder);
      const dropDir = path.join(UPLOADS_DIR, linkRec.dropFolder);

      const boundary = '----AirBridgeAbortTestBoundary7357';
      const pathsJson = JSON.stringify([
        'Design-Assets/first.txt',
        'Design-Assets/large.bin',
      ]);
      const part1 =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="paths"\r\n\r\n` +
        `${pathsJson}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="first.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\n` +
        `complete-first-file-content\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="large.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n` +
        `${'A'.repeat(64 * 1024)}`;
      const fullExpectedLen = Buffer.byteLength(part1) + 512 * 1024;

      const parsedUrl = new URL(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
      );
      await new Promise((resolve) => {
        const req = http.request({
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: parsedUrl.pathname,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(fullExpectedLen),
            'x-airbridge-simulated-peer': 'true',
          },
        });
        req.on('error', () => resolve());
        req.on('close', () => resolve());
        req.write(part1, () => {
          setTimeout(() => {
            req.destroy();
          }, 80);
        });
      });

      const firstFilePath = path.join(dropDir, 'Design-Assets', 'first.txt');
      const largeFilePath = path.join(dropDir, 'Design-Assets', 'large.bin');

      // Wait briefly for asynchronous server unlink cleanup
      for (let i = 0; i < 20; i++) {
        if (!fs.existsSync(firstFilePath) && !fs.existsSync(largeFilePath)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(
        fs.existsSync(firstFilePath),
        false,
        'Completed file from aborted multipart request must be unlinked',
      );
      assert.equal(
        fs.existsSync(largeFilePath),
        false,
        'Partially written file from aborted multipart request must be unlinked',
      );
      assert.equal(
        linkRec.uploadCount,
        0,
        'Aborted upload must not consume single-use receive link',
      );

      // Retrying the same file on the single-use link must succeed with exact filename
      const retryForm = new FormData();
      retryForm.append('paths', JSON.stringify(['Design-Assets/first.txt']));
      retryForm.append(
        'files',
        new Blob(['retried-content'], { type: 'text/plain' }),
        'Design-Assets/first.txt',
      );
      const retryRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: retryForm,
        },
      );
      assert.equal(retryRes.status, 201);
      assert.equal(fs.readFileSync(firstFilePath, 'utf8'), 'retried-content');
      assert.equal(linkRec.uploadCount, 1);
    });
  });

  it('preserves nested directories across multi-batch (250 files) uploads on a multi-use receive link', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          mode: 'receive',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      const linkRec = getShareLinkById(created.id);
      const dropDir = path.join(UPLOADS_DIR, linkRec.dropFolder);

      const uploadBatch = async (startIdx, count) => {
        const form = new FormData();
        const paths = [];
        for (let i = startIdx; i < startIdx + count; i++) {
          paths.push(`Album/sub-${i % 5}/photo-${i}.txt`);
        }
        form.append('paths', JSON.stringify(paths));
        for (let i = 0; i < paths.length; i++) {
          form.append(
            'files',
            new Blob([`payload-${startIdx + i}`], { type: 'text/plain' }),
            paths[i],
          );
        }
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/upload`,
          {
            method: 'POST',
            headers: { 'x-airbridge-simulated-peer': 'true' },
            body: form,
          },
        );
        assert.equal(res.status, 201);
        const data = await res.json();
        assert.equal(data.uploadedCount, count);
      };

      await uploadBatch(0, 200);
      await uploadBatch(200, 50);

      assert.equal(
        fs.readFileSync(
          path.join(dropDir, 'Album', 'sub-0', 'photo-0.txt'),
          'utf8',
        ),
        'payload-0',
      );
      assert.equal(
        fs.readFileSync(
          path.join(dropDir, 'Album', 'sub-4', 'photo-249.txt'),
          'utf8',
        ),
        'payload-249',
      );
    });
  });

  it('serves sandboxed inline previews with PIN enforcement, unsafe extension fallback, bundle indexing, and strict rejections', async () => {
    await withServer(async (url) => {
      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      fs.writeFileSync(path.join(UPLOADS_DIR, 'sample.png'), pngBytes);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'notes.txt'),
        'Hello preview world',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'unsafe.html'),
        '<script>alert(1)</script>',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'secret.txt.abenc'),
        'ABENC1encryptedpayload',
      );
      const subDir = path.join(UPLOADS_DIR, 'PreviewFolder');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'inside.txt'), 'nested');

      const hostJsonHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerHeaders = { 'x-airbridge-simulated-peer': 'true' };

      // 1. PIN-protected autoAccept file: 401 before verify, 200 GET & HEAD after verify with sandboxed CSP, downloadCount unchanged
      const pinLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'sample.png',
          expiresIn: '1h',
          requirePin: true,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(pinLinkRes.status, 201);
      const pinLink = await pinLinkRes.json();

      const unverifiedPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(pinLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(unverifiedPreview.status, 401);

      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(pinLink.token)}/verify`,
        {
          method: 'POST',
          headers: { ...peerHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: pinLink.pin }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();
      assert.ok(accessToken);

      const headPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(pinLink.token)}/preview?access=${encodeURIComponent(accessToken)}`,
        { method: 'HEAD', headers: peerHeaders },
      );
      assert.equal(headPreview.status, 200);
      assert.match(
        headPreview.headers.get('content-security-policy') || '',
        /^sandbox;\s+default-src 'none';/,
      );
      assert.equal(
        headPreview.headers.get('x-content-type-options'),
        'nosniff',
      );

      const getPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(pinLink.token)}/preview?access=${encodeURIComponent(accessToken)}`,
        { headers: peerHeaders },
      );
      assert.equal(getPreview.status, 200);
      assert.match(
        getPreview.headers.get('content-security-policy') || '',
        /^sandbox;\s+default-src 'none';/,
      );
      assert.equal(getPreview.headers.get('content-disposition'), null);
      assert.deepEqual(Buffer.from(await getPreview.arrayBuffer()), pngBytes);
      assert.equal(getShareLinkById(pinLink.id).downloadCount, 0);

      // 2. Unsafe extension (.html) forces attachment + application/octet-stream + sandboxed CSP
      const htmlLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'unsafe.html',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(htmlLinkRes.status, 201);
      const htmlLink = await htmlLinkRes.json();

      const htmlPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(htmlLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(htmlPreview.status, 200);
      assert.equal(
        htmlPreview.headers.get('content-type'),
        'application/octet-stream',
      );
      assert.match(
        htmlPreview.headers.get('content-disposition') || '',
        /^attachment;/,
      );
      assert.match(
        htmlPreview.headers.get('content-security-policy') || '',
        /^sandbox;\s+default-src 'none';/,
      );

      // 3. Bundle indexing: requires ?item=, previews file item, rejects folder/encrypted/out-of-range
      const bundleRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          paths: ['notes.txt', 'PreviewFolder', 'secret.txt.abenc'],
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(bundleRes.status, 201);
      const bundleLink = await bundleRes.json();

      const bundleNoIdx = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(bundleNoIdx.status, 400);

      const bundleFile = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview?item=0`,
        { headers: peerHeaders },
      );
      assert.equal(bundleFile.status, 200);
      assert.equal(await bundleFile.text(), 'Hello preview world');

      const bundleFolder = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview?item=1`,
        { headers: peerHeaders },
      );
      assert.equal(bundleFolder.status, 400);

      const bundleEncrypted = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview?item=2`,
        { headers: peerHeaders },
      );
      assert.equal(bundleEncrypted.status, 403);

      const bundleOutOfRange = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview?item=99`,
        { headers: peerHeaders },
      );
      assert.equal(bundleOutOfRange.status, 400);

      // 4. Single-use link rejects /preview with 403
      const singleUseRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'notes.txt',
          expiresIn: '1h',
          requirePin: false,
          singleUse: true,
          autoAccept: true,
        }),
      });
      assert.equal(singleUseRes.status, 201);
      const singleUseLink = await singleUseRes.json();

      const singleUsePreview = await fetch(
        `${url}/api/share/${encodeURIComponent(singleUseLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(singleUsePreview.status, 403);

      // 5. Approval-gated (autoAccept: false) link rejects /preview with 403
      const approvalRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'sample.png',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: false,
        }),
      });
      assert.equal(approvalRes.status, 201);
      const approvalLink = await approvalRes.json();

      const approvalPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(approvalLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(approvalPreview.status, 403);

      // 6. Receive-mode link rejects /preview with 400
      const receiveRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          mode: 'receive',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(receiveRes.status, 201);
      const receiveLink = await receiveRes.json();

      const receivePreview = await fetch(
        `${url}/api/share/${encodeURIComponent(receiveLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(receivePreview.status, 400);
    });
  });

  it('supports 3d and 7d expiry presets, clamps numeric durations to 7 days, and enforces numeric maxDownloads with live PATCH updates', async () => {
    await withServer(async (url) => {
      const snippetDir = path.join(UPLOADS_DIR, 'Shared_Snippets');
      fs.mkdirSync(snippetDir, { recursive: true });
      fs.writeFileSync(
        path.join(snippetDir, 'snippet-test.txt'),
        'Release checklist: run migrations, verify healthcheck',
      );

      const hostJsonHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerHeaders = { 'x-airbridge-simulated-peer': 'true' };

      // 1. Create a link with 7d expiry and maxDownloads: 3
      const before7d = Date.now();
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'Shared_Snippets/snippet-test.txt',
          expiresIn: '7d',
          maxDownloads: 3,
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const link = await createRes.json();
      assert.equal(link.expiresIn, '7d');
      assert.equal(link.maxDownloads, 3);
      assert.equal(link.singleUse, false);
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      assert.ok(
        link.expiresAt >= before7d + sevenDaysMs - 5000 &&
          link.expiresAt <= Date.now() + sevenDaysMs + 5000,
        'Expected 7d expiry timestamp',
      );

      // 2. Public meta exposes maxDownloads and blocks inline preview (GET and HEAD) for download-capped links
      const metaRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/meta`,
        { headers: peerHeaders },
      );
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.maxDownloads, 3);
      assert.equal(meta.singleUse, false);
      assert.equal(meta.downloadCount, 0);

      const previewRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(previewRes.status, 403);
      const previewBody = await previewRes.json();
      assert.equal(previewBody.status, 'preview_disabled');

      const previewHeadRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/preview`,
        { method: 'HEAD', headers: peerHeaders },
      );
      assert.equal(previewHeadRes.status, 403);

      // Verify maxDownloads: 2 cannot be bypassed via repeated /preview calls (GET or HEAD)
      const cap2Res = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'Shared_Snippets/snippet-test.txt',
          expiresIn: '1h',
          requirePin: false,
          maxDownloads: 2,
          autoAccept: true,
        }),
      });
      assert.equal(cap2Res.status, 201);
      const cap2Link = await cap2Res.json();
      for (let i = 0; i < 3; i++) {
        const cap2Preview = await fetch(
          `${url}/api/share/${encodeURIComponent(cap2Link.token)}/preview`,
          { headers: peerHeaders },
        );
        assert.equal(cap2Preview.status, 403);
        const cap2Body = await cap2Preview.json();
        assert.equal(cap2Body.status, 'preview_disabled');

        const cap2Head = await fetch(
          `${url}/api/share/${encodeURIComponent(cap2Link.token)}/preview`,
          { method: 'HEAD', headers: peerHeaders },
        );
        assert.equal(cap2Head.status, 403);
      }

      // Bundle previews (?item=0 / ?item=99) are also rejected before item resolution when maxDownloads is set
      const bundleCapRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          paths: ['Shared_Snippets/snippet-test.txt', 'Shared_Snippets'],
          expiresIn: '1h',
          requirePin: false,
          maxDownloads: 2,
          autoAccept: true,
        }),
      });
      assert.equal(bundleCapRes.status, 201);
      const bundleCapLink = await bundleCapRes.json();
      for (const query of ['?item=0', '?item=99']) {
        const bundlePreview = await fetch(
          `${url}/api/share/${encodeURIComponent(bundleCapLink.token)}/preview${query}`,
          { headers: peerHeaders },
        );
        assert.equal(bundlePreview.status, 403);
        const bundlePreviewBody = await bundlePreview.json();
        assert.equal(bundlePreviewBody.status, 'preview_disabled');
      }

      // 3. Enforce maxDownloads = 3, rejecting the 4th download with HTTP 410 exhausted
      for (let i = 1; i <= 3; i++) {
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(link.token)}/download`,
          { headers: peerHeaders },
        );
        assert.equal(dlRes.status, 200, `Download ${i} should succeed`);
        await dlRes.text();
      }
      const fourthDl = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/download`,
        { headers: { ...peerHeaders, Accept: 'application/json' } },
      );
      assert.equal(fourthDl.status, 410);
      const exhaustedBody = await fourthDl.json();
      assert.equal(exhaustedBody.status, 'exhausted');

      // 4. Reject invalid maxDownloads values with HTTP 400
      for (const invalidVal of [0, -2, 1001, 2.5, 'abc']) {
        const badRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: hostJsonHeaders,
          body: JSON.stringify({
            path: 'Shared_Snippets/snippet-test.txt',
            maxDownloads: invalidVal,
          }),
        });
        assert.equal(
          badRes.status,
          400,
          `Expected 400 for maxDownloads=${String(invalidVal)}`,
        );
      }

      // 5. Numeric expiresIn > 7d clamps to 7d, and PATCH supports 3d + live maxDownloads edits
      const clampedRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'Shared_Snippets/snippet-test.txt',
          expiresIn: 30 * 24 * 60 * 60 * 1000,
          singleUse: true,
        }),
      });
      assert.equal(clampedRes.status, 201);
      const clampedLink = await clampedRes.json();
      assert.equal(clampedLink.expiresIn, '7d');
      assert.equal(clampedLink.maxDownloads, 1);
      assert.equal(clampedLink.singleUse, true);

      const patchRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(clampedLink.id)}`,
        {
          method: 'PATCH',
          headers: hostJsonHeaders,
          body: JSON.stringify({
            expiresIn: '3d',
            maxDownloads: 5,
          }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.expiresIn, '3d');
      assert.equal(patched.maxDownloads, 5);
      assert.equal(patched.singleUse, false);

      const patchedPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(clampedLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(patchedPreview.status, 403);
      assert.equal((await patchedPreview.json()).status, 'preview_disabled');

      // PATCH back to unlimited (null) -> inline preview works again
      const unlimitedRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(clampedLink.id)}`,
        {
          method: 'PATCH',
          headers: hostJsonHeaders,
          body: JSON.stringify({ maxDownloads: null }),
        },
      );
      assert.equal(unlimitedRes.status, 200);
      const unlimited = await unlimitedRes.json();
      assert.equal(unlimited.maxDownloads, null);
      assert.equal(unlimited.singleUse, false);

      const unlimitedPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(clampedLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(unlimitedPreview.status, 200);
      assert.match(await unlimitedPreview.text(), /Release checklist/);

      // PATCH from unlimited (null) -> capped (2) immediately blocks preview again
      const recappedRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(clampedLink.id)}`,
        {
          method: 'PATCH',
          headers: hostJsonHeaders,
          body: JSON.stringify({ maxDownloads: 2 }),
        },
      );
      assert.equal(recappedRes.status, 200);
      const recappedPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(clampedLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(recappedPreview.status, 403);
      assert.equal((await recappedPreview.json()).status, 'preview_disabled');
    });
  });

  it('enforces invalid item index errors, receive-mode 400 responses, and preview 403 precedence before item bounds checks', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'guard-check-a.txt'),
        'guard check file a',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'guard-check-b.txt'),
        'guard check file b',
      );

      const hostJsonHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerHeaders = { 'x-airbridge-simulated-peer': 'true' };

      // 1. Unlimited auto-accept bundle link: invalid ?item= values return 400 on download and preview
      const bundleRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          paths: ['guard-check-a.txt', 'guard-check-b.txt'],
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(bundleRes.status, 201);
      const bundleLink = await bundleRes.json();

      for (const badItem of ['-1', '2', '99', 'abc', '0.5']) {
        const dlRes = await fetch(
          `${url}/api/share/${encodeURIComponent(bundleLink.token)}/download?item=${encodeURIComponent(badItem)}`,
          { headers: peerHeaders },
        );
        assert.equal(dlRes.status, 400);
        const dlBody = await dlRes.json();
        assert.equal(dlBody.status, 'bad_request');
        assert.equal(dlBody.error, 'Invalid item index');

        const prevRes = await fetch(
          `${url}/api/share/${encodeURIComponent(bundleLink.token)}/preview?item=${encodeURIComponent(badItem)}`,
          { headers: peerHeaders },
        );
        assert.equal(prevRes.status, 400);
        assert.match(prevRes.headers.get('cache-control') || '', /no-store/i);
        const prevBody = await prevRes.json();
        assert.equal(prevBody.status, 'bad_request');
        assert.equal(prevBody.error, 'Invalid item index');
      }

      // Browser HTML download request with invalid ?item= still renders branded HTML 400 page
      const htmlBadItemRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundleLink.token)}/download?item=99`,
        {
          headers: {
            ...peerHeaders,
            Accept: 'text/html',
          },
        },
      );
      assert.equal(htmlBadItemRes.status, 400);
      assert.match(htmlBadItemRes.headers.get('content-type') || '', /html/i);
      assert.match(await htmlBadItemRes.text(), /Invalid item index/);

      // 2. Receive-mode link returns JSON 400 on both download (even with Accept: text/html) and preview
      const receiveRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          mode: 'receive',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(receiveRes.status, 201);
      const receiveLink = await receiveRes.json();

      const receiveDlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(receiveLink.token)}/download`,
        {
          headers: {
            ...peerHeaders,
            Accept: 'text/html',
          },
        },
      );
      assert.equal(receiveDlRes.status, 400);
      assert.match(receiveDlRes.headers.get('content-type') || '', /json/i);
      assert.equal(
        (await receiveDlRes.json()).error,
        'This link is configured for receiving uploads only',
      );

      const receivePreviewRes = await fetch(
        `${url}/api/share/${encodeURIComponent(receiveLink.token)}/preview`,
        { headers: peerHeaders },
      );
      assert.equal(receivePreviewRes.status, 400);
      assert.match(
        receivePreviewRes.headers.get('cache-control') || '',
        /no-store/i,
      );
      assert.equal(
        (await receivePreviewRes.json()).error,
        'This link is configured for receiving uploads only',
      );

      // 3. Preview 403 checks (download-limited and approval-gated) take precedence over ?item= bounds validation
      const limitedRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'guard-check-a.txt',
          expiresIn: '1h',
          requirePin: false,
          maxDownloads: 2,
          autoAccept: true,
        }),
      });
      assert.equal(limitedRes.status, 201);
      const limitedLink = await limitedRes.json();

      const limitedPreviewBadItem = await fetch(
        `${url}/api/share/${encodeURIComponent(limitedLink.token)}/preview?item=999`,
        { headers: peerHeaders },
      );
      assert.equal(limitedPreviewBadItem.status, 403);
      const limitedPreviewBody = await limitedPreviewBadItem.json();
      assert.equal(limitedPreviewBody.status, 'preview_disabled');

      const approvalRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostJsonHeaders,
        body: JSON.stringify({
          path: 'guard-check-a.txt',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: false,
        }),
      });
      assert.equal(approvalRes.status, 201);
      const approvalLink = await approvalRes.json();

      const approvalPreviewBadItem = await fetch(
        `${url}/api/share/${encodeURIComponent(approvalLink.token)}/preview?item=999`,
        { headers: peerHeaders },
      );
      assert.equal(approvalPreviewBadItem.status, 403);
      const approvalPreviewBody = await approvalPreviewBadItem.json();
      assert.equal(approvalPreviewBody.status, 'approval_required');
    });
  });

  it('keeps extracted grant-token and approval helpers private and rejects cross-subject or malformed tokens', () => {
    const shareLinksModule = require('../security/shareLinks');
    const securityBarrel = require('../security');

    for (const symbol of [
      'signShareGrantToken',
      'parseAndVerifyShareGrantToken',
      'approvePendingAccessRequest',
    ]) {
      assert.strictEqual(shareLinksModule[symbol], undefined);
      assert.strictEqual(securityBarrel[symbol], undefined);
    }

    shareLinksModule.clearShareLinks();
    try {
      const link = shareLinksModule.createShareLink({
        relPath: 'helper-test.txt',
        name: 'helper-test.txt',
        isDirectory: false,
        size: 12,
        fileCount: 1,
        requirePin: true,
        pin: '4321',
        autoAccept: false,
        clientIp: '127.0.0.1',
        createdBy: { deviceId: 'host-dev', isHost: true },
      });
      assert.ok(link && link.id);

      const pinToken = shareLinksModule.issueSharePinAccessToken(
        link,
        '::ffff:10.0.0.8',
      );
      assert.equal(
        shareLinksModule.verifySharePinAccessToken(
          pinToken,
          link.id,
          '10.0.0.8',
          link.pinVersion,
        ),
        true,
      );
      assert.equal(
        shareLinksModule.verifySharePinAccessToken(
          pinToken,
          link.id,
          '10.0.0.9',
          link.pinVersion,
        ),
        false,
      );
      assert.equal(
        shareLinksModule.verifyShareApprovalToken(
          pinToken,
          link.id,
          '10.0.0.8',
          'download',
          null,
        ),
        false,
      );

      // Verify decideShareAccessRequest approval path
      const manualReqRes = shareLinksModule.createShareAccessRequest(link, {
        clientIp: '::ffff:10.0.0.7',
        action: 'download',
      });
      assert.equal(manualReqRes.ok, true);
      const decideRes = shareLinksModule.decideShareAccessRequest(
        link.id,
        manualReqRes.request.requestId,
        'accept',
        { isHost: true },
      );
      assert.equal(decideRes.ok, true);
      const manualStatusRes = shareLinksModule.getShareAccessRequestStatus(
        link,
        manualReqRes.request.requestId,
        '10.0.0.7',
      );
      assert.equal(manualStatusRes.ok, true);
      assert.equal(manualStatusRes.request.status, 'approved');
      assert.equal(
        shareLinksModule.verifyShareApprovalToken(
          manualStatusRes.request.approvalToken,
          link.id,
          '10.0.0.7',
          'download',
          null,
          { requireHostApproval: true },
        ),
        true,
      );

      // Verify updateShareLink autoAccept approval path
      const reqRes = shareLinksModule.createShareAccessRequest(link, {
        clientIp: '::ffff:10.0.0.8',
        action: 'download',
      });
      assert.equal(reqRes.ok, true);
      assert.equal(reqRes.request.status, 'pending');

      const updateRes = shareLinksModule.updateShareLink(
        link.id,
        { autoAccept: true },
        { isHost: true },
      );
      assert.equal(updateRes.ok, true);

      const statusRes = shareLinksModule.getShareAccessRequestStatus(
        link,
        reqRes.request.requestId,
        '10.0.0.8',
      );
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.request.status, 'approved');
      const approvalToken = statusRes.request.approvalToken;
      assert.ok(approvalToken);

      assert.equal(
        shareLinksModule.verifyShareApprovalToken(
          approvalToken,
          link.id,
          '10.0.0.8',
          'download',
          null,
          { requireHostApproval: true },
        ),
        true,
      );
      assert.equal(
        shareLinksModule.verifySharePinAccessToken(
          approvalToken,
          link.id,
          '10.0.0.8',
          link.pinVersion,
        ),
        false,
      );

      for (const badToken of [
        '',
        'no-dot',
        'a.b.c',
        '.sig',
        'raw.',
        `${pinToken.split('.')[0]}.short`,
        `${pinToken.split('.')[0]}.${'x'.repeat(pinToken.split('.')[1].length)}`,
        'not_valid_json.invalid_sig',
      ]) {
        assert.equal(
          shareLinksModule.verifySharePinAccessToken(
            badToken,
            link.id,
            '10.0.0.8',
          ),
          false,
        );
        assert.equal(
          shareLinksModule.verifyShareApprovalToken(
            badToken,
            link.id,
            '10.0.0.8',
            'download',
            null,
          ),
          false,
        );
      }
    } finally {
      shareLinksModule.clearShareLinks();
    }
  });

  it('scopes single-item bundle validation to O(1) syscalls, reuses resolved file stat, and preserves security parity', async () => {
    await withServer(async (url) => {
      const hostJsonHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      };
      const peerHeaders = { 'x-airbridge-simulated-peer': 'true' };

      const smallDir = path.join(UPLOADS_DIR, 'scoped-o1-small');
      const largeDir = path.join(UPLOADS_DIR, 'scoped-o1-large');
      fs.mkdirSync(smallDir, { recursive: true });
      fs.mkdirSync(largeDir, { recursive: true });

      const smallPaths = [];
      for (let i = 0; i < 2; i++) {
        const name = `s_${String(i).padStart(2, '0')}.txt`;
        fs.writeFileSync(
          path.join(smallDir, name),
          `small-payload-${i}-ABCDEFGHIJKLMNOPQRSTUVWXYZ`,
        );
        smallPaths.push(`scoped-o1-small/${name}`);
      }

      const largePaths = [];
      for (let i = 0; i < 40; i++) {
        const name = `l_${String(i).padStart(2, '0')}.txt`;
        fs.writeFileSync(
          path.join(largeDir, name),
          `large-payload-${i}-ABCDEFGHIJKLMNOPQRSTUVWXYZ`,
        );
        largePaths.push(`scoped-o1-large/${name}`);
      }

      const createBundle = async (paths, extra = {}) => {
        const res = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: hostJsonHeaders,
          body: JSON.stringify({
            paths,
            expiresIn: '1h',
            requirePin: false,
            singleUse: false,
            autoAccept: true,
            ...extra,
          }),
        });
        assert.equal(res.status, 201);
        return res.json();
      };

      const smallLink = await createBundle(smallPaths);
      const largeLink = await createBundle(largePaths);

      const origLstat = fs.promises.lstat;
      const origRealpath = fs.promises.realpath;
      const origRealpathNative = fs.realpath.native;
      let lstatCount = 0;
      let realpathCount = 0;

      fs.promises.lstat = async (...args) => {
        lstatCount += 1;
        return origLstat.apply(fs.promises, args);
      };
      fs.promises.realpath = async (...args) => {
        realpathCount += 1;
        return origRealpath.apply(fs.promises, args);
      };
      fs.realpath.native = (...args) => {
        realpathCount += 1;
        return origRealpathNative.apply(fs.realpath, args);
      };

      const measure = async (fn) => {
        lstatCount = 0;
        realpathCount = 0;
        const result = await fn();
        return { result, lstatCount, realpathCount };
      };

      try {
        // 1. Single-item GET download: constant O(1) syscalls regardless of bundle size (2 vs 40)
        // Expected for 1-level subdir file without redundant resolveSafeVaultEntry: 2 lstat (dir + file), 2 realpath (root + file)
        const smallDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(smallLink.token)}/download?item=1`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          return r.text();
        });
        assert.equal(
          smallDl.result,
          'small-payload-1-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        );

        const largeDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/download?item=27`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          return r.text();
        });
        assert.equal(
          largeDl.result,
          'large-payload-27-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        );
        assert.equal(smallDl.lstatCount, 2);
        assert.equal(smallDl.realpathCount, 2);
        assert.equal(largeDl.lstatCount, smallDl.lstatCount);
        assert.equal(largeDl.realpathCount, smallDl.realpathCount);

        // 2. Single-item HEAD download & HTTP Range 206 request: same constant O(1) syscalls
        const headDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/download?item=12`,
            { method: 'HEAD', headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          return r.headers.get('content-length');
        });
        assert.equal(
          Number(headDl.result),
          Buffer.byteLength('large-payload-12-ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
        );
        assert.equal(headDl.lstatCount, 2);
        assert.equal(headDl.realpathCount, 2);

        const rangeDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/download?item=12`,
            { headers: { ...peerHeaders, Range: 'bytes=0-15' } },
          );
          assert.equal(r.status, 206);
          return r.text();
        });
        assert.equal(rangeDl.result, 'large-payload-12');
        assert.equal(rangeDl.lstatCount, 2);
        assert.equal(rangeDl.realpathCount, 2);

        // 3. Single-item inline preview (GET and HEAD): constant O(1) syscalls
        const previewGet = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/preview?item=35`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          assert.match(
            r.headers.get('content-security-policy') || '',
            /^sandbox;\s+default-src 'none';/,
          );
          return r.text();
        });
        assert.equal(
          previewGet.result,
          'large-payload-35-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        );
        assert.equal(previewGet.lstatCount, 2);
        assert.equal(previewGet.realpathCount, 2);

        const previewHead = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/preview?item=35`,
            { method: 'HEAD', headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          return r.status;
        });
        assert.equal(previewHead.lstatCount, 2);
        assert.equal(previewHead.realpathCount, 2);

        // 4. Omitting ?item= on bundle preview or passing invalid ?item= rejects with 400 and 0 FS calls
        const missingItemPreview = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/preview`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 400);
          return r.json();
        });
        assert.equal(missingItemPreview.result.status, 'bad_request');
        assert.equal(missingItemPreview.lstatCount, 0);
        assert.equal(missingItemPreview.realpathCount, 0);

        const invalidItemDownload = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/download?item=999`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 400);
          return r.json();
        });
        assert.equal(invalidItemDownload.result.error, 'Invalid item index');
        assert.equal(invalidItemDownload.lstatCount, 0);
        assert.equal(invalidItemDownload.realpathCount, 0);

        // 5. PIN-protected bundle: 401 with 0 FS calls before verify; 200 with O(1) FS calls after verify
        const pinLink = await createBundle(largePaths, { requirePin: true });
        const unauthDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(pinLink.token)}/download?item=5`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 401);
          return r.json();
        });
        assert.equal(unauthDl.result.requirePin, true);
        assert.equal(unauthDl.result.error, 'PIN verification required');
        assert.equal(unauthDl.lstatCount, 0);
        assert.equal(unauthDl.realpathCount, 0);

        const verifyRes = await fetch(
          `${url}/api/share/${encodeURIComponent(pinLink.token)}/verify`,
          {
            method: 'POST',
            headers: { ...peerHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: pinLink.pin }),
          },
        );
        assert.equal(verifyRes.status, 200);
        const { accessToken } = await verifyRes.json();

        const authDl = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(pinLink.token)}/download?item=5&access=${encodeURIComponent(accessToken)}`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          return r.text();
        });
        assert.equal(
          authDl.result,
          'large-payload-5-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        );
        assert.equal(authDl.lstatCount, 2);
        assert.equal(authDl.realpathCount, 2);

        // 6. Full-bundle ZIP download (no ?item=) still validates all bundle items
        const fullZip = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(largeLink.token)}/download`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 200);
          assert.match(r.headers.get('content-type') || '', /zip/i);
          return Buffer.from(await r.arrayBuffer());
        });
        assert.ok(fullZip.result.length > 0);
        assert.ok(
          fullZip.lstatCount >= 40,
          `Expected full-bundle ZIP to validate all 40 items, got lstatCount=${fullZip.lstatCount}`,
        );

        // 7. Deleting a requested item revokes the link and returns 410
        const deleteLink = await createBundle(smallPaths);
        fs.unlinkSync(path.join(smallDir, 's_01.txt'));
        const deletedRes = await fetch(
          `${url}/api/share/${encodeURIComponent(deleteLink.token)}/download?item=1`,
          { headers: peerHeaders },
        );
        assert.equal(deletedRes.status, 410);
        assert.equal(getShareLinkById(deleteLink.id).revoked, true);

        // Subsequent request on revoked link returns 410 with 0 FS calls
        const revokedRetry = await measure(async () => {
          const r = await fetch(
            `${url}/api/share/${encodeURIComponent(deleteLink.token)}/download?item=0`,
            { headers: peerHeaders },
          );
          assert.equal(r.status, 410);
          return r.status;
        });
        assert.equal(revokedRetry.lstatCount, 0);
        assert.equal(revokedRetry.realpathCount, 0);

        // Restore s_01.txt and test symlink replacement -> 410 + revocation
        fs.writeFileSync(
          path.join(smallDir, 's_01.txt'),
          'small-payload-1-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        );
        const symLinkBundle = await createBundle(smallPaths);
        const outsideDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'airbridge-o1-sym-'),
        );
        const outsideFile = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(outsideFile, 'outside-secret');
        try {
          fs.unlinkSync(path.join(smallDir, 's_01.txt'));
          let symlinkCreated = true;
          try {
            fs.symlinkSync(outsideFile, path.join(smallDir, 's_01.txt'));
          } catch (err) {
            if (err.code === 'EPERM' || err.code === 'EACCES') {
              symlinkCreated = false;
            } else {
              throw err;
            }
          }
          if (symlinkCreated) {
            const symRes = await fetch(
              `${url}/api/share/${encodeURIComponent(symLinkBundle.token)}/preview?item=1`,
              { headers: peerHeaders },
            );
            assert.equal(symRes.status, 410);
            assert.equal(getShareLinkById(symLinkBundle.id).revoked, true);
          }
        } finally {
          fs.rmSync(outsideDir, { recursive: true, force: true });
        }
      } finally {
        fs.promises.lstat = origLstat;
        fs.promises.realpath = origRealpath;
        fs.realpath.native = origRealpathNative;
      }
    });
  });

  it('preserves active, expired, and exhausted download-lease behavior across pruning, revocation, host eviction, and path invalidation', () => {
    const shareLinksModule = require('../security/shareLinks');
    const originalDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    const makeReq = (ip) => ({
      method: 'GET',
      ip,
      socket: { remoteAddress: ip },
    });

    try {
      shareLinksModule.clearShareLinks();

      // 1. Exhausted link with active lease must survive pruneStaleLinks
      const activeLeaseLink = shareLinksModule.createShareLink({
        relPath: 'leases/active.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.1'),
          activeLeaseLink,
          { start: 0, end: 9 },
        ),
        true,
      );

      // 2. Exhausted link with 1 expired lease + 1 active lease must survive pruneStaleLinks
      const mixedLeaseLink = shareLinksModule.createShareLink({
        relPath: 'leases/mixed.bin',
        maxDownloads: 2,
        createdBy: { isHost: true },
      });
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.2'),
          mixedLeaseLink,
          { start: 0, end: 9 },
        ),
        true,
      );

      // 3. Exhausted link whose lease expires before pruning must be pruned
      const expiredLeaseLink = shareLinksModule.createShareLink({
        relPath: 'leases/expired-lease.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.3'),
          expiredLeaseLink,
          { start: 0, end: 9 },
        ),
        true,
      );

      // Advance 2 minutes and add the second (still-active) lease on mixedLeaseLink
      fakeNow += 2 * 60 * 1000;
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.4'),
          mixedLeaseLink,
          { start: 0, end: 9 },
        ),
        true,
      );
      // Also refresh activeLeaseLink so it remains active after +4m
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.1'),
          activeLeaseLink,
          { start: 10, end: 19 },
        ),
        true,
      );

      // 4. Non-exhausted active link must survive pruning
      const openLink = shareLinksModule.createShareLink({
        relPath: 'leases/open.bin',
        maxDownloads: 5,
        createdBy: { isHost: true },
      });

      // 5. Revoked link and time-expired link must be pruned
      const revokedLink = shareLinksModule.createShareLink({
        relPath: 'leases/revoked.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.0.5'),
          revokedLink,
          { start: 0, end: 9 },
        ),
        true,
      );
      assert.equal(
        shareLinksModule.revokeShareLink(revokedLink.id, { isHost: true }).ok,
        true,
      );

      const timeExpiredLink = shareLinksModule.createShareLink({
        relPath: 'leases/time-expired.bin',
        expiresIn: 60 * 1000,
        createdBy: { isHost: true },
      });

      // Fill remaining slots to MAX_ACTIVE_LINKS with stale exhausted links
      const existingCount = 6;
      const staleIds = [];
      for (let i = existingCount; i < MAX_ACTIVE_LINKS; i++) {
        const stale = shareLinksModule.createShareLink({
          relPath: `leases/stale-${i}.bin`,
          singleUse: true,
          createdBy: { isHost: true },
        });
        stale.downloadCount = 1;
        staleIds.push(stale.id);
      }

      // Advance 4 minutes (total +6m from start):
      // - expiredLeaseLink's lease and mixedLeaseLink's first lease (10.10.0.2) are expired
      // - activeLeaseLink's refreshed lease and mixedLeaseLink's second lease (10.10.0.4) are active
      // - timeExpiredLink is expired
      fakeNow += 4 * 60 * 1000;

      // Trigger pruneStaleLinks via createShareLink
      const postPruneLink = shareLinksModule.createShareLink({
        relPath: 'leases/post-prune.bin',
        createdBy: { isHost: true },
      });
      assert.ok(shareLinksModule.getShareLinkById(postPruneLink.id));
      assert.ok(shareLinksModule.getShareLinkById(activeLeaseLink.id));
      assert.ok(shareLinksModule.getShareLinkById(mixedLeaseLink.id));
      assert.ok(shareLinksModule.getShareLinkById(openLink.id));
      assert.equal(
        shareLinksModule.getShareLinkById(expiredLeaseLink.id),
        null,
      );
      assert.equal(shareLinksModule.getShareLinkById(revokedLink.id), null);
      assert.equal(shareLinksModule.getShareLinkById(timeExpiredLink.id), null);
      assert.equal(shareLinksModule.getShareLinkById(staleIds[0]), null);

      // Verify exhausted-with-lease resolution still works for active leases only
      assert.equal(
        shareLinksModule.resolveShareToken(activeLeaseLink.token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.0.1'),
        }).ok,
        true,
      );
      assert.equal(
        shareLinksModule.resolveShareToken(mixedLeaseLink.token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.0.2'),
        }).ok,
        false,
      );
      assert.equal(
        shareLinksModule.resolveShareToken(mixedLeaseLink.token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.0.4'),
        }).ok,
        true,
      );

      // 6. invalidateShareLinksForPaths clears leases for matching links without affecting unrelated links
      const invalidated = shareLinksModule.invalidateShareLinksForPaths([
        'leases/mixed.bin',
      ]);
      assert.equal(invalidated, 1);
      assert.equal(
        shareLinksModule.resolveShareToken(mixedLeaseLink.token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.0.4'),
        }).status,
        'unavailable',
      );
      assert.equal(
        shareLinksModule.resolveShareToken(activeLeaseLink.token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.0.1'),
        }).ok,
        true,
      );

      // 7. Host eviction at MAX_ACTIVE_LINKS clears evicted non-host link's leases
      shareLinksModule.clearShareLinks();
      const nonHostLinks = [];
      for (let i = 0; i < MAX_ACTIVE_LINKS; i++) {
        const peerLink = shareLinksModule.createShareLink({
          relPath: `peer/file-${i}.bin`,
          singleUse: true,
          createdBy: { isHost: false, deviceId: `dev_${Math.floor(i / 40)}` },
        });
        nonHostLinks.push(peerLink);
      }
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.1.1'),
          nonHostLinks[0],
          { start: 0, end: 9 },
        ),
        true,
      );
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.10.1.2'),
          nonHostLinks[1],
          { start: 0, end: 9 },
        ),
        true,
      );
      const hostLink = shareLinksModule.createShareLink({
        relPath: 'host/priority.bin',
        createdBy: { isHost: true },
      });
      assert.ok(shareLinksModule.getShareLinkById(hostLink.id));
      assert.equal(shareLinksModule.getShareLinkById(nonHostLinks[0].id), null);
      assert.ok(shareLinksModule.getShareLinkById(nonHostLinks[1].id));
      assert.equal(
        shareLinksModule.resolveShareToken(nonHostLinks[1].token, {
          allowExhaustedWithLease: true,
          req: makeReq('10.10.1.2'),
        }).ok,
        true,
      );
    } finally {
      Date.now = originalDateNow;
      shareLinksModule.clearShareLinks();
    }
  });

  it('enforces global download-lease cap by evicting expired leases first, then oldest active leases, without leaking empty inner maps', () => {
    const shareLinksModule = require('../security/shareLinks');
    const originalDateNow = Date.now;
    let fakeNow = 1_700_100_000_000;
    Date.now = () => fakeNow;

    const makeReq = (ip) => ({
      method: 'GET',
      ip,
      socket: { remoteAddress: ip },
    });

    try {
      shareLinksModule.clearShareLinks();

      const linkExpired = shareLinksModule.createShareLink({
        relPath: 'cap/expired.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      const linkRefreshed = shareLinksModule.createShareLink({
        relPath: 'cap/refreshed.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      const linkOldestActive = shareLinksModule.createShareLink({
        relPath: 'cap/oldest-active.bin',
        singleUse: true,
        createdBy: { isHost: true },
      });
      const linkMulti = shareLinksModule.createShareLink({
        relPath: 'cap/multi.bin',
        maxDownloads: 2,
        createdBy: { isHost: true },
      });
      const linkBulk = shareLinksModule.createShareLink({
        relPath: 'cap/bulk.bin',
        maxDownloads: 1000,
        createdBy: { isHost: true },
      });
      const linkOverflow = shareLinksModule.createShareLink({
        relPath: 'cap/overflow.bin',
        maxDownloads: 10,
        createdBy: { isHost: true },
      });

      // Lease 1 (will expire first): linkExpired at t=0
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.20.0.1'),
          linkExpired,
          { start: 0, end: 9 },
        ),
        true,
      );

      // Lease 2 (will be refreshed later): linkRefreshed at t=+10s
      fakeNow += 10_000;
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.20.0.2'),
          linkRefreshed,
          { start: 0, end: 9 },
        ),
        true,
      );

      // Lease 3 (oldest un-refreshed active lease): linkOldestActive at t=+20s
      fakeNow += 10_000;
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.20.0.3'),
          linkOldestActive,
          { start: 0, end: 9 },
        ),
        true,
      );

      // Lease 4: linkMulti at t=+25s
      fakeNow += 5_000;
      assert.equal(
        shareLinksModule.consumeShareDownload(makeReq('10.20.0.4'), linkMulti, {
          start: 0,
          end: 9,
        }),
        true,
      );

      // Fill remaining 9,996 slots (total = 10,000 = global lease cap) at t=+30s
      fakeNow += 5_000;
      for (let i = 0; i < 9996; i++) {
        linkBulk.downloadCount = 0;
        assert.equal(
          shareLinksModule.consumeShareDownload(
            makeReq(`10.21.${Math.floor(i / 250)}.${(i % 250) + 1}`),
            linkBulk,
            { start: 0, end: 9 },
          ),
          true,
        );
      }

      // Refresh Lease 2 at t=+40s so it is now newer than Lease 3 (linkOldestActive)
      fakeNow += 10_000;
      assert.equal(
        shareLinksModule.consumeShareDownload(
          makeReq('10.20.0.2'),
          linkRefreshed,
          { start: 10, end: 19 },
        ),
        true,
      );

      // Advance to t=+5m+1s: ONLY Lease 1 (linkExpired) is expired; all other 9,999 are active
      fakeNow = 1_700_100_000_000 + 5 * 60 * 1000 + 1_000;

      // Track outer-map deletions to ensure empty inner map for linkExpired is removed
      const deletedKeys = [];
      const originalMapDelete = Map.prototype.delete;
      Map.prototype.delete = function patchedDelete(key) {
        if (typeof key === 'string') {
          deletedKeys.push(key);
        }
        return originalMapDelete.call(this, key);
      };

      try {
        // Inserting a new lease at cap evicts the expired Lease 1 FIRST (and deletes its empty inner map)
        assert.equal(
          shareLinksModule.consumeShareDownload(
            makeReq('10.20.0.5'),
            linkOverflow,
            { start: 0, end: 9 },
          ),
          true,
        );
        assert.ok(
          deletedKeys.includes(linkExpired.id),
          'Expected empty inner map for linkExpired to be deleted on expiry eviction',
        );

        // Lease 3 (oldest active) must NOT have been evicted yet
        assert.equal(
          shareLinksModule.resolveShareToken(linkOldestActive.token, {
            allowExhaustedWithLease: true,
            req: makeReq('10.20.0.3'),
          }).ok,
          true,
        );

        // Overlapping range on linkMulti (maxDownloads: 2) replaces its own lease in place without evicting Lease 3
        assert.equal(
          shareLinksModule.consumeShareDownload(
            makeReq('10.20.0.4'),
            linkMulti,
            { start: 0, end: 9 },
          ),
          true,
        );
        assert.equal(
          shareLinksModule.resolveShareToken(linkOldestActive.token, {
            allowExhaustedWithLease: true,
            req: makeReq('10.20.0.3'),
          }).ok,
          true,
        );

        // Now all 10,000 leases are active; inserting another new lease must evict Lease 3 (oldest active)
        deletedKeys.length = 0;
        assert.equal(
          shareLinksModule.consumeShareDownload(
            makeReq('10.20.0.6'),
            linkOverflow,
            { start: 0, end: 9 },
          ),
          true,
        );
        assert.ok(
          deletedKeys.includes(linkOldestActive.id),
          'Expected empty inner map for linkOldestActive to be deleted on oldest-lease eviction',
        );
        assert.equal(
          shareLinksModule.resolveShareToken(linkOldestActive.token, {
            allowExhaustedWithLease: true,
            req: makeReq('10.20.0.3'),
          }).status,
          'exhausted',
        );
        // Lease 2 (created earlier than Lease 3, but refreshed later) must still be active
        assert.equal(
          shareLinksModule.resolveShareToken(linkRefreshed.token, {
            allowExhaustedWithLease: true,
            req: makeReq('10.20.0.2'),
          }).ok,
          true,
        );

        // Revoking linkRefreshed deletes its outer-map entry without leaving an empty inner map
        deletedKeys.length = 0;
        assert.equal(
          shareLinksModule.revokeShareLink(linkRefreshed.id, { isHost: true })
            .ok,
          true,
        );
        assert.ok(
          deletedKeys.includes(linkRefreshed.id),
          'Expected outer-map entry for linkRefreshed to be deleted on revocation',
        );
      } finally {
        Map.prototype.delete = originalMapDelete;
      }
    } finally {
      Date.now = originalDateNow;
      shareLinksModule.clearShareLinks();
    }
  });

  it('does not scan unrelated links during stale-link pruning or path invalidation under 10,000 active leases', () => {
    const shareLinksModule = require('../security/shareLinks');
    const makeReq = (ip) => ({
      method: 'GET',
      ip,
      socket: { remoteAddress: ip },
    });

    try {
      shareLinksModule.clearShareLinks();

      // Populate 200 active links with 10,000 active download leases (50 each)
      for (let i = 0; i < 200; i++) {
        const link = shareLinksModule.createShareLink({
          relPath: `keep/item-${i}.bin`,
          maxDownloads: 100,
          createdBy: { isHost: true },
        });
        for (let j = 0; j < 50; j++) {
          shareLinksModule.consumeShareDownload(
            makeReq(`10.30.${Math.floor(i / 2)}.${(i % 2) * 100 + j + 1}`),
            link,
            { start: 0, end: 1023 },
          );
        }
      }

      // Fill remaining 1,800 slots with stale exhausted links
      for (let i = 0; i < MAX_ACTIVE_LINKS - 200; i++) {
        const stale = shareLinksModule.createShareLink({
          relPath: `stale/item-${i}.bin`,
          singleUse: true,
          createdBy: { isHost: true },
        });
        stale.downloadCount = 1;
      }

      // Measure map iteration calls and latency during pruneStaleLinks
      let mapKeysCalls = 0;
      let mapEntriesCalls = 0;
      const originalKeys = Map.prototype.keys;
      const originalEntries = Map.prototype.entries;
      Map.prototype.keys = function countedKeys() {
        mapKeysCalls += 1;
        return originalKeys.call(this);
      };
      Map.prototype.entries = function countedEntries() {
        mapEntriesCalls += 1;
        return originalEntries.call(this);
      };

      try {
        const pruneStart = performance.now();
        shareLinksModule.createShareLink({
          relPath: 'keep/trigger.bin',
          createdBy: { isHost: true },
        });
        const pruneMs = performance.now() - pruneStart;

        assert.equal(
          mapKeysCalls,
          0,
          `Expected 0 Map.prototype.keys() scans during pruneStaleLinks, got ${mapKeysCalls}`,
        );
        assert.equal(
          mapEntriesCalls,
          1,
          `Expected exactly 1 Map.prototype.entries() scan (shareLinksById) during pruneStaleLinks, got ${mapEntriesCalls}`,
        );
        assert.ok(
          pruneMs < 100,
          `Expected pruneStaleLinks under 10,000 leases to complete in <100ms, took ${pruneMs.toFixed(2)}ms`,
        );

        // Add 500 links to invalidate while 10,000 leases remain active on unrelated links
        for (let i = 0; i < 500; i++) {
          shareLinksModule.createShareLink({
            relPath: `remove-dir/file-${i}.bin`,
            createdBy: { isHost: true },
          });
        }

        mapKeysCalls = 0;
        mapEntriesCalls = 0;
        const invStart = performance.now();
        const invalidated = shareLinksModule.invalidateShareLinksForPaths([
          'remove-dir',
        ]);
        const invMs = performance.now() - invStart;

        assert.equal(invalidated, 500);
        assert.equal(
          mapKeysCalls,
          0,
          `Expected 0 Map.prototype.keys() scans during invalidateShareLinksForPaths, got ${mapKeysCalls}`,
        );
        assert.equal(
          mapEntriesCalls,
          0,
          `Expected 0 Map.prototype.entries() scans during invalidateShareLinksForPaths, got ${mapEntriesCalls}`,
        );
        assert.ok(
          invMs < 100,
          `Expected invalidateShareLinksForPaths under 10,000 leases to complete in <100ms, took ${invMs.toFixed(2)}ms`,
        );
      } finally {
        Map.prototype.keys = originalKeys;
        Map.prototype.entries = originalEntries;
      }
    } finally {
      shareLinksModule.clearShareLinks();
    }
  });

  function buildSyntheticAbenc2Buffer(metaCipherLen = 64, dataBytesLen = 256) {
    const headerLen = 38;
    const totalLen = headerLen + 4 + metaCipherLen + dataBytesLen;
    const buf = Buffer.alloc(totalLen);
    buf.write('ABENC2', 0, 'ascii');
    buf.fill(0x11, 6, 22); // 16-byte salt
    buf.fill(0x22, 22, 34); // 12-byte baseNonce
    buf.writeUInt32BE(4096, 34); // chunkSize
    buf.writeUInt32BE(metaCipherLen, 38); // metaCipherLen
    buf.fill(0xaa, 42, 42 + metaCipherLen); // encrypted metadata frame
    buf.fill(0x55, 42 + metaCipherLen); // encrypted data chunks (must never be returned)
    return buf;
  }

  it('GET /:token/encrypted-header returns bounded ABENC2 prefix without consuming single-use quota or emitting SSE exhausted', async () => {
    await withServer(async (url) => {
      const abenc2Buf = buildSyntheticAbenc2Buffer(96, 512);
      const expectedPrefixLen = 38 + 4 + 96;
      fs.writeFileSync(path.join(UPLOADS_DIR, 'secret.pdf.abenc'), abenc2Buf);

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'secret.pdf.abenc',
          expiresIn: '1h',
          requirePin: false,
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Open SSE subscription to ensure no exhausted event is sent during header preflight
      const sseController = new AbortController();
      const sseEvents = [];
      const sseRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/events`,
        {
          headers: { 'x-airbridge-simulated-peer': 'true' },
          signal: sseController.signal,
        },
      );
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body.getReader();
      const sseReadPromise = (async () => {
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { done, value } = await sseReader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              if (line.startsWith('data:')) {
                try {
                  sseEvents.push(JSON.parse(line.slice(5).trim()));
                } catch {}
              }
            }
          }
        } catch {}
      })();

      try {
        // Call encrypted-header three times (simulating wrong passphrase attempts / reloads)
        for (let i = 0; i < 3; i++) {
          const headerRes = await fetch(
            `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header`,
            { headers: { 'x-airbridge-simulated-peer': 'true' } },
          );
          assert.equal(headerRes.status, 200);
          assert.equal(
            headerRes.headers.get('content-type'),
            'application/octet-stream',
          );
          assert.equal(
            headerRes.headers.get('x-content-type-options'),
            'nosniff',
          );
          assert.ok(
            String(headerRes.headers.get('cache-control') || '').includes(
              'no-store',
            ),
          );
          const prefix = Buffer.from(await headerRes.arrayBuffer());
          assert.equal(prefix.length, expectedPrefixLen);
          assert.deepEqual(prefix, abenc2Buf.subarray(0, expectedPrefixLen));
        }

        const linkRecord = getShareLinkById(created.id);
        assert.equal(linkRecord.downloadCount, 0);
        assert.equal(
          sseEvents.some((ev) => ev.status === 'exhausted'),
          false,
          'Header preflight must never emit SSE exhausted',
        );

        // Actual download succeeds and consumes the single-use slot
        const downloadRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download`,
          { headers: { 'x-airbridge-simulated-peer': 'true' } },
        );
        assert.equal(downloadRes.status, 200);
        const downloaded = Buffer.from(await downloadRes.arrayBuffer());
        assert.deepEqual(downloaded, abenc2Buf);
        assert.equal(getShareLinkById(created.id).downloadCount, 1);

        // Subsequent header requests now see 410 exhausted
        const afterExhaustedRes = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header`,
          { headers: { 'x-airbridge-simulated-peer': 'true' } },
        );
        assert.equal(afterExhaustedRes.status, 410);
      } finally {
        sseController.abort();
        await sseReadPromise.catch(() => {});
      }
    });
  });

  it('GET /:token/encrypted-header enforces PIN (401) and host approval (403) matching /download', async () => {
    await withServer(async (url) => {
      const abenc2Buf = buildSyntheticAbenc2Buffer(64, 128);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'guarded.bin.abenc'), abenc2Buf);

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'guarded.bin.abenc',
          expiresIn: '1h',
          requirePin: true,
          autoAccept: false,
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Without PIN access token -> 401
      const noPinRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(noPinRes.status, 401);

      // Verify PIN to get access token
      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: created.pin }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();

      // With PIN access token but without host approval -> 403
      const noApprovalRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header?access=${encodeURIComponent(accessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(noApprovalRes.status, 403);

      // Request and approve access
      const reqAccessRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
          body: JSON.stringify({ action: 'download' }),
        },
      );
      assert.equal(reqAccessRes.status, 202);
      const { requestId } = await reqAccessRes.json();

      const decideRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}/requests/${encodeURIComponent(requestId)}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      assert.equal(decideRes.status, 200);

      const statusRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(requestId)}`,
        {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-share-access': accessToken,
          },
        },
      );
      assert.equal(statusRes.status, 200);
      const { approvalToken } = await statusRes.json();
      assert.ok(approvalToken);

      // With both PIN access token and approval token -> 200 and downloadCount remains 0
      const okHeaderRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header?access=${encodeURIComponent(accessToken)}&approval=${encodeURIComponent(approvalToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(okHeaderRes.status, 200);
      const prefix = Buffer.from(await okHeaderRes.arrayBuffer());
      assert.equal(prefix.length, 38 + 4 + 64);
      assert.equal(getShareLinkById(created.id).downloadCount, 0);
    });
  });

  it('GET /:token/encrypted-header rejects non-.abenc, ABENC1, directories, corrupt headers, and supports bundles with ?item', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'plain.txt'), 'hello world');
      const abenc1Buf = Buffer.concat([
        Buffer.from('ABENC1', 'ascii'),
        Buffer.alloc(64, 0x33),
      ]);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'legacy.txt.abenc'), abenc1Buf);
      const abenc2Buf = buildSyntheticAbenc2Buffer(48, 128);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'modern.txt.abenc'), abenc2Buf);
      fs.mkdirSync(path.join(UPLOADS_DIR, 'folder-item'), { recursive: true });
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'folder-item', 'inside.txt'),
        'x',
      );

      // Oversized metaCipherLen (> 64 KiB + 16)
      const oversizedBuf = Buffer.alloc(64);
      oversizedBuf.write('ABENC2', 0, 'ascii');
      oversizedBuf.writeUInt32BE(64 * 1024 + 17, 38);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'oversized.bin.abenc'),
        oversizedBuf,
      );

      // Truncated metadata frame
      const truncatedMetaBuf = Buffer.alloc(50);
      truncatedMetaBuf.write('ABENC2', 0, 'ascii');
      truncatedMetaBuf.writeUInt32BE(128, 38);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'truncated.bin.abenc'),
        truncatedMetaBuf,
      );

      const createBundleRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [
            'plain.txt',
            'legacy.txt.abenc',
            'modern.txt.abenc',
            'folder-item',
            'oversized.bin.abenc',
            'truncated.bin.abenc',
          ],
          expiresIn: '1h',
          requirePin: false,
          singleUse: true,
        }),
      });
      assert.equal(createBundleRes.status, 201);
      const bundle = await createBundleRes.json();

      // Missing ?item on bundle -> 400
      const noItemRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(noItemRes.status, 400);

      // Plain file -> 415
      const plainRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=0`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(plainRes.status, 415);

      // Legacy ABENC1 -> 415
      const abenc1Res = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=1`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(abenc1Res.status, 415);

      // Valid ABENC2 item -> 200 with exact prefix bytes
      const abenc2Res = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=2`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(abenc2Res.status, 200);
      const prefix = Buffer.from(await abenc2Res.arrayBuffer());
      assert.deepEqual(prefix, abenc2Buf.subarray(0, 38 + 4 + 48));

      // Directory -> 400
      const dirRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=3`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(dirRes.status, 400);

      // Oversized metaCipherLen -> 400
      const oversizedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=4`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(oversizedRes.status, 400);

      // Truncated metadata frame -> 400
      const truncRes = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/encrypted-header?item=5`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(truncRes.status, 400);

      // None of these consumed download quota
      assert.equal(getShareLinkById(bundle.id).downloadCount, 0);
    });
  });

  it('GET /:token/encrypted-header applies per-IP rate limiting', async () => {
    await withServer(async (url) => {
      const abenc2Buf = buildSyntheticAbenc2Buffer(48, 64);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'ratelimit.bin.abenc'),
        abenc2Buf,
      );

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'ratelimit.bin.abenc',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      for (let i = 0; i < 30; i++) {
        const res = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header`,
          { headers: { 'x-airbridge-simulated-peer': 'true' } },
        );
        assert.equal(res.status, 200);
      }

      const limitedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(limitedRes.status, 429);
    });
  });

  it('GET /:token/download and /:token/preview skip Express br/gzip compression, preserve Content-Length, and emit no-transform', async () => {
    const crypto = require('crypto');

    const rawHttpGet = (targetUrl, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.get(targetUrl, { headers }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        });
        req.on('error', reject);
      });

    await withServer(async (url) => {
      const binaryPayload = crypto.randomBytes(128 * 1024);
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'incompressible-share.bin'),
        binaryPayload,
      );

      const folderDir = path.join(UPLOADS_DIR, 'uncompressed-zip-folder');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(
        path.join(folderDir, 'chunk.bin'),
        crypto.randomBytes(64 * 1024),
      );

      const createFileLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'incompressible-share.bin',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(createFileLinkRes.status, 201);
      const fileLink = await createFileLinkRes.json();

      for (const acceptEncoding of ['br, gzip', 'br', 'gzip']) {
        const dlRes = await rawHttpGet(
          `${url}/api/share/${encodeURIComponent(fileLink.token)}/download`,
          {
            'Accept-Encoding': acceptEncoding,
            'x-airbridge-simulated-peer': 'true',
          },
        );
        assert.equal(
          dlRes.status,
          200,
          `Download with Accept-Encoding: ${acceptEncoding} should return 200`,
        );
        assert.equal(
          dlRes.headers['content-encoding'],
          undefined,
          `Download with Accept-Encoding: ${acceptEncoding} must not be compressed on the fly`,
        );
        assert.equal(
          dlRes.headers['content-length'],
          String(binaryPayload.length),
          `Download with Accept-Encoding: ${acceptEncoding} must preserve Content-Length`,
        );
        assert.match(
          dlRes.headers['cache-control'] || '',
          /\bno-transform\b/i,
          `Download with Accept-Encoding: ${acceptEncoding} must include no-transform in Cache-Control`,
        );
        assert.match(
          dlRes.headers['cache-control'] || '',
          /\bno-store\b/i,
          `Download with Accept-Encoding: ${acceptEncoding} must retain no-store in Cache-Control`,
        );
        assert.equal(
          dlRes.body.equals(binaryPayload),
          true,
          `Download with Accept-Encoding: ${acceptEncoding} must return exact unmodified binary bytes`,
        );
      }

      const previewRes = await rawHttpGet(
        `${url}/api/share/${encodeURIComponent(fileLink.token)}/preview`,
        {
          'Accept-Encoding': 'br, gzip',
          'x-airbridge-simulated-peer': 'true',
        },
      );
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.headers['content-encoding'], undefined);
      assert.equal(
        previewRes.headers['content-length'],
        String(binaryPayload.length),
      );
      assert.match(
        previewRes.headers['cache-control'] || '',
        /\bno-transform\b/i,
      );
      assert.equal(previewRes.body.equals(binaryPayload), true);

      const createFolderLinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'uncompressed-zip-folder',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
          autoAccept: true,
        }),
      });
      assert.equal(createFolderLinkRes.status, 201);
      const folderLink = await createFolderLinkRes.json();

      const folderDlRes = await rawHttpGet(
        `${url}/api/share/${encodeURIComponent(folderLink.token)}/download`,
        {
          'Accept-Encoding': 'br, gzip',
          'x-airbridge-simulated-peer': 'true',
        },
      );
      assert.equal(folderDlRes.status, 200);
      assert.equal(folderDlRes.headers['content-encoding'], undefined);
      assert.match(
        folderDlRes.headers['cache-control'] || '',
        /\bno-transform\b/i,
      );
      assert.equal(
        folderDlRes.body.subarray(0, 4).toString('ascii'),
        'PK\x03\x04',
      );
    });
  });

  it('emits download_started and download_completed SSE/WS events and purges ephemeral vault files on exhaustion, revocation, and expiry', async () => {
    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
    );
    const wsMessages = [];

    const waitUntil = async (fn, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    const file1 = path.join(UPLOADS_DIR, 'ephemeral-one.txt');
    const sharedFile = path.join(UPLOADS_DIR, 'shared-two-links.txt');
    const revokeFile = path.join(UPLOADS_DIR, 'revoke-me.txt');

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          wsMessages.push(JSON.parse(raw.toString()));
        } catch {}
      });

      // 1. Ephemeral single-use file: emits download_started -> download_completed -> exhausted and purges file
      fs.writeFileSync(file1, 'ephemeral-payload-one');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'ephemeral-one.txt',
          singleUse: true,
          ephemeral: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const link1 = await createRes.json();
      assert.equal(link1.ephemeral, true);
      assert.equal(link1.singleUse, true);

      const sseEvents = [];
      const sseDone = new Promise((resolve, reject) => {
        const req = http.get(
          `${url}/api/share/${encodeURIComponent(link1.token)}/events`,
          {
            headers: {
              Accept: 'text/event-stream',
              'x-airbridge-simulated-peer': 'true',
            },
          },
          (res) => {
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              buf += chunk;
              const blocks = buf.split('\n\n');
              buf = blocks.pop() || '';
              for (const block of blocks) {
                const line = block
                  .split('\n')
                  .find((l) => l.startsWith('data: '));
                if (line) sseEvents.push(JSON.parse(line.slice(6)));
              }
            });
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
      });

      await new Promise((r) => setTimeout(r, 40));

      const dlRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link1.token)}/download`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(dlRes.status, 200);
      assert.equal(await dlRes.text(), 'ephemeral-payload-one');
      await sseDone;

      assert.deepEqual(
        sseEvents.map((e) => e.status),
        ['download_started', 'download_completed', 'exhausted'],
      );
      assert.equal(sseEvents[1].completedDownloads, 1);
      assert.equal(
        await waitUntil(() =>
          wsMessages.some(
            (e) =>
              e.type === 'share_links_updated' &&
              e.id === link1.id &&
              e.action === 'download_started',
          ),
        ),
        true,
      );
      assert.equal(
        await waitUntil(() =>
          wsMessages.some(
            (e) =>
              e.type === 'share_links_updated' &&
              e.id === link1.id &&
              e.action === 'download_completed',
          ),
        ),
        true,
      );

      assert.equal(
        await waitUntil(() => !fs.existsSync(file1)),
        true,
        'Ephemeral file should be deleted after single-use download completes',
      );
      assert.equal(
        await waitUntil(() =>
          wsMessages.some(
            (b) =>
              b.type === 'files_deleted' &&
              Array.isArray(b.filenames) &&
              b.filenames.includes('ephemeral-one.txt'),
          ),
        ),
        true,
      );

      // 2. Shared file referenced by another active share link is NOT deleted on ephemeral purge
      fs.writeFileSync(sharedFile, 'keep-me-alive');

      const keepLink = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'shared-two-links.txt',
            singleUse: false,
            ephemeral: false,
          }),
        })
      ).json();
      assert.ok(keepLink.id);

      const ephLink2 = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'shared-two-links.txt',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();

      const dl2 = await fetch(
        `${url}/api/share/${encodeURIComponent(ephLink2.token)}/download`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(dl2.status, 200);
      assert.equal(await dl2.text(), 'keep-me-alive');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        fs.existsSync(sharedFile),
        true,
        'File referenced by another active share link must not be purged',
      );

      // 3. Revoking an ephemeral link immediately purges the unreferenced vault file
      fs.writeFileSync(revokeFile, 'bye-on-revoke');
      const ephRevoke = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'revoke-me.txt',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();

      const delRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(ephRevoke.id)}`,
        {
          method: 'DELETE',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(delRes.status, 200);
      assert.equal(
        await waitUntil(() => !fs.existsSync(revokeFile)),
        true,
        'Ephemeral file should be purged when share link is revoked',
      );
    } finally {
      ws.close();
      mainServer.closeAllConnections?.();
      await new Promise((resolve) => mainServer.close(resolve));
      for (const fp of [file1, sharedFile, revokeFile]) {
        try {
          fs.unlinkSync(fp);
        } catch {}
      }
    }
  });

  it('tracks byte-range leases across sequential, out-of-order, parallel, aborted, 416, multi-client, and expired transfers', async () => {
    const {
      server: mainServer,
      BOOT_HOST_SECRET,
      UPLOADS_DIR,
    } = require('../index');
    const shareLinksModule = require('../security/shareLinks');

    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const peerHeaders = { 'x-airbridge-simulated-peer': '1' };

    const seqFile = path.join(UPLOADS_DIR, 'node-seq-ephemeral.bin');
    const probeFile = path.join(UPLOADS_DIR, 'node-probe-ephemeral.bin');
    const parFile = path.join(UPLOADS_DIR, 'node-parallel-ephemeral.bin');
    const abortFile = path.join(UPLOADS_DIR, 'node-abort-ephemeral.bin');
    const multiFile = path.join(UPLOADS_DIR, 'node-multi-two.bin');
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCD'); // 40 bytes

    const waitUntil = async (fn, timeoutMs = 2000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    try {
      // 1. Sequential 206 Range requests on single-use ephemeral link + 416 validation
      fs.writeFileSync(seqFile, payload);
      const link1 = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'node-seq-ephemeral.bin',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();

      // Unsatisfiable / invalid Range requests return 416 without consuming quota
      for (const badRange of [
        'bytes=40-50',
        'bytes=20-10',
        'bytes=abc-def',
        'bytes=0-5, 10-15',
      ]) {
        const r416 = await fetch(
          `${url}/api/share/${encodeURIComponent(link1.token)}/download`,
          { headers: { ...peerHeaders, Range: badRange } },
        );
        assert.equal(r416.status, 416, `Expected 416 for ${badRange}`);
        assert.equal(r416.headers.get('content-range'), 'bytes */40');
      }
      const after416 = shareLinksModule.getShareLinkById(link1.id);
      assert.equal(after416.downloadCount, 0);
      assert.equal(after416.completedDownloads, 0);

      // Subscribe to SSE before chunks
      const sseController = new AbortController();
      const sseEvents = [];
      const ssePromise = (async () => {
        try {
          const sseRes = await fetch(
            `${url}/api/share/${encodeURIComponent(link1.token)}/events`,
            { headers: peerHeaders, signal: sseController.signal },
          );
          const reader = sseRes.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const frames = buf.split('\n\n');
            buf = frames.pop();
            for (const frame of frames) {
              const dataLine = frame
                .split('\n')
                .find((l) => l.startsWith('data: '));
              if (dataLine) {
                sseEvents.push(JSON.parse(dataLine.slice(6)));
              }
            }
          }
        } catch {}
      })();
      await waitUntil(() => sseEvents.length >= 1);

      // Chunk 1: bytes=0-19
      const c1 = await fetch(
        `${url}/api/share/${encodeURIComponent(link1.token)}/download`,
        { headers: { ...peerHeaders, Range: 'bytes=0-19' } },
      );
      assert.equal(c1.status, 206);
      assert.equal(await c1.text(), payload.subarray(0, 20).toString());
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        fs.existsSync(seqFile),
        true,
        'Ephemeral file must stay intact between sequential Range chunks',
      );
      const midLink1 = shareLinksModule.getShareLinkById(link1.id);
      assert.equal(midLink1.downloadCount, 1);
      assert.equal(midLink1.completedDownloads, 0);
      assert.equal(
        sseEvents.some((e) => e.status === 'exhausted'),
        false,
        'Must not emit exhausted after partial 206 chunk',
      );

      // Chunk 2: bytes=20-39 completes full coverage -> download_completed + exhausted + purge
      const c2 = await fetch(
        `${url}/api/share/${encodeURIComponent(link1.token)}/download`,
        { headers: { ...peerHeaders, Range: 'bytes=20-39' } },
      );
      assert.equal(c2.status, 206);
      assert.equal(await c2.text(), payload.subarray(20).toString());
      assert.equal(
        await waitUntil(() => !fs.existsSync(seqFile)),
        true,
        'Ephemeral file must purge once full byte range [0, size-1] is committed',
      );
      assert.equal(
        await waitUntil(() => sseEvents.some((e) => e.status === 'exhausted')),
        true,
      );
      sseController.abort();
      await ssePromise;
      const doneLink1 = shareLinksModule.getShareLinkById(link1.id);
      assert.equal(doneLink1.downloadCount, 1);
      assert.equal(doneLink1.completedDownloads, 1);
      assert.equal(
        sseEvents.filter((e) => e.status === 'download_completed').length,
        1,
      );
      assert.equal(sseEvents.filter((e) => e.status === 'exhausted').length, 1);

      // Subsequent request is 410 Gone
      const afterDone = await fetch(
        `${url}/api/share/${encodeURIComponent(link1.token)}/download`,
        { headers: peerHeaders },
      );
      assert.equal(afterDone.status, 410);

      // 2. Out-of-order / media-player suffix tail probe (bytes=-10) then head (bytes=0-29)
      fs.writeFileSync(probeFile, payload);
      const linkProbe = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'node-probe-ephemeral.bin',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();

      const tailRes = await fetch(
        `${url}/api/share/${encodeURIComponent(linkProbe.token)}/download`,
        { headers: { ...peerHeaders, Range: 'bytes=-10' } },
      );
      assert.equal(tailRes.status, 206);
      assert.equal(await tailRes.text(), payload.subarray(30).toString());
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(fs.existsSync(probeFile), true);
      assert.equal(
        shareLinksModule.getShareLinkById(linkProbe.id).completedDownloads,
        0,
      );

      const headRes = await fetch(
        `${url}/api/share/${encodeURIComponent(linkProbe.token)}/download`,
        { headers: { ...peerHeaders, Range: 'bytes=0-29' } },
      );
      assert.equal(headRes.status, 206);
      assert.equal(await headRes.text(), payload.subarray(0, 30).toString());
      assert.equal(await waitUntil(() => !fs.existsSync(probeFile)), true);

      // 3. Parallel non-overlapping Range requests from one client consume 1 download and complete once
      fs.writeFileSync(parFile, payload);
      const linkPar = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'node-parallel-ephemeral.bin',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();
      const parResponses = await Promise.all(
        ['bytes=0-9', 'bytes=10-19', 'bytes=20-29', 'bytes=30-39'].map((rg) =>
          fetch(
            `${url}/api/share/${encodeURIComponent(linkPar.token)}/download`,
            { headers: { ...peerHeaders, Range: rg } },
          ).then(async (r) => ({ status: r.status, text: await r.text() })),
        ),
      );
      for (const r of parResponses) {
        assert.equal(r.status, 206);
      }
      assert.equal(await waitUntil(() => !fs.existsSync(parFile)), true);
      const donePar = shareLinksModule.getShareLinkById(linkPar.id);
      assert.equal(donePar.downloadCount, 1);
      assert.equal(donePar.completedDownloads, 1);

      // 4. Aborted 200 OK full download and aborted 206 chunk release/refund and allow retry
      fs.writeFileSync(abortFile, payload);
      const linkAbort = await (
        await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            path: 'node-abort-ephemeral.bin',
            singleUse: true,
            ephemeral: true,
          }),
        })
      ).json();
      const recAbort = shareLinksModule.getShareLinkById(linkAbort.id);
      // Simulate aborted 200 OK via consume + begin + finish(completed: false)
      const fullLeaseMeta = { deferCommit: true };
      const fakeReqA = {
        method: 'GET',
        ip: '10.99.0.1',
        socket: { remoteAddress: '10.99.0.1' },
      };
      assert.equal(
        shareLinksModule.consumeShareDownload(
          fakeReqA,
          recAbort,
          null,
          fullLeaseMeta,
        ),
        true,
      );
      shareLinksModule.beginShareDownload(recAbort);
      const abortedFull = shareLinksModule.finishShareDownload(recAbort, {
        completed: false,
        leaseMeta: fullLeaseMeta,
      });
      assert.equal(abortedFull.downloadCount, 0);
      assert.equal(abortedFull.completedDownloads, 0);
      assert.equal(abortedFull.exhausted, false);

      // Simulate aborted 206 middle chunk after committing [0, 19]: retry [20, 39] succeeds
      const r1Meta = { deferCommit: true };
      assert.equal(
        shareLinksModule.consumeShareDownload(
          fakeReqA,
          recAbort,
          { start: 0, end: 19, fileSize: 40 },
          r1Meta,
        ),
        true,
      );
      shareLinksModule.beginShareDownload(recAbort);
      shareLinksModule.finishShareDownload(recAbort, {
        completed: true,
        leaseMeta: r1Meta,
      });

      const r2AbortMeta = { deferCommit: true };
      assert.equal(
        shareLinksModule.consumeShareDownload(
          fakeReqA,
          recAbort,
          { start: 20, end: 39, fileSize: 40 },
          r2AbortMeta,
        ),
        true,
      );
      shareLinksModule.beginShareDownload(recAbort);
      const r2Aborted = shareLinksModule.finishShareDownload(recAbort, {
        completed: false,
        leaseMeta: r2AbortMeta,
      });
      assert.equal(r2Aborted.completedDownloads, 0);
      assert.equal(r2Aborted.hasActiveLeases, true);

      // Retry [20, 39] succeeds without overlap error and completes the file
      const r2RetryMeta = { deferCommit: true };
      assert.equal(
        shareLinksModule.consumeShareDownload(
          fakeReqA,
          recAbort,
          { start: 20, end: 39, fileSize: 40 },
          r2RetryMeta,
        ),
        true,
      );
      shareLinksModule.beginShareDownload(recAbort);
      const r2Done = shareLinksModule.finishShareDownload(recAbort, {
        completed: true,
        leaseMeta: r2RetryMeta,
      });
      assert.equal(r2Done.downloadCompleted, true);
      assert.equal(r2Done.completedDownloads, 1);
      assert.equal(r2Done.exhausted, true);
      assert.equal(r2Done.hasActiveLeases, false);

      // 5. Multi-download (maxDownloads: 2) allows 2 distinct clients and blocks 3rd with exhausted
      fs.writeFileSync(multiFile, payload);
      const linkMulti = shareLinksModule.createShareLink({
        relPath: 'node-multi-two.bin',
        maxDownloads: 2,
        createdBy: { isHost: true },
      });
      for (const ip of ['10.88.0.1', '10.88.0.2']) {
        const reqClient = {
          method: 'GET',
          ip,
          socket: { remoteAddress: ip },
        };
        for (const rg of [
          { start: 0, end: 19, fileSize: 40 },
          { start: 20, end: 39, fileSize: 40 },
        ]) {
          const m = { deferCommit: true };
          assert.equal(
            shareLinksModule.consumeShareDownload(reqClient, linkMulti, rg, m),
            true,
          );
          shareLinksModule.beginShareDownload(linkMulti);
          shareLinksModule.finishShareDownload(linkMulti, {
            completed: true,
            leaseMeta: m,
          });
        }
      }
      assert.equal(linkMulti.downloadCount, 2);
      assert.equal(linkMulti.completedDownloads, 2);
      const thirdReq = {
        method: 'GET',
        ip: '10.88.0.3',
        socket: { remoteAddress: '10.88.0.3' },
      };
      assert.equal(
        shareLinksModule.resolveShareToken(linkMulti.token, {
          allowExhaustedWithLease: true,
          req: thirdReq,
        }).status,
        'exhausted',
      );

      // 6. Expired uncompleted ranged lease refunds downloadCount slot
      const originalDateNow = Date.now;
      let fakeNow = Date.now();
      Date.now = () => fakeNow;
      try {
        const expLink = shareLinksModule.createShareLink({
          relPath: 'node-multi-two.bin',
          singleUse: true,
          ephemeral: true,
          createdBy: { isHost: true },
        });
        const reqExp = {
          method: 'GET',
          ip: '10.77.0.1',
          socket: { remoteAddress: '10.77.0.1' },
        };
        const expMeta = { deferCommit: true };
        assert.equal(
          shareLinksModule.consumeShareDownload(
            reqExp,
            expLink,
            { start: 0, end: 19, fileSize: 40 },
            expMeta,
          ),
          true,
        );
        shareLinksModule.beginShareDownload(expLink);
        shareLinksModule.finishShareDownload(expLink, {
          completed: true,
          leaseMeta: expMeta,
        });
        assert.equal(expLink.downloadCount, 1);
        assert.equal(expLink.completedDownloads, 0);

        // Advance past 5m lease TTL: resolveShareToken lazily prunes and refunds downloadCount
        fakeNow += 6 * 60 * 1000;
        const resolvedAfterExpiry = shareLinksModule.resolveShareToken(
          expLink.token,
          {
            allowExhaustedWithLease: true,
            req: {
              method: 'GET',
              ip: '10.77.0.2',
              socket: { remoteAddress: '10.77.0.2' },
            },
          },
        );
        assert.equal(resolvedAfterExpiry.ok, true);
        assert.equal(expLink.downloadCount, 0);
        assert.equal(expLink.completedDownloads, 0);
      } finally {
        Date.now = originalDateNow;
      }
    } finally {
      mainServer.closeAllConnections?.();
      await new Promise((resolve) => mainServer.close(resolve));
      for (const fp of [seqFile, probeFile, parFile, abortFile, multiFile]) {
        try {
          fs.unlinkSync(fp);
        } catch {}
      }
    }
  });

  it('supports lazy directory browsing, per-file download/preview/encrypted-header, and full ZIP on shared folders and bundles', async () => {
    await withServer(async (url) => {
      const folderName = 'BrowseRoot';
      const folderDir = path.join(UPLOADS_DIR, folderName);
      const subDir = path.join(folderDir, 'docs');
      const hiddenDir = path.join(folderDir, '.hidden-dir');
      const privateOnlyDir = path.join(folderDir, 'private-only');
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(hiddenDir, { recursive: true });
      fs.mkdirSync(privateOnlyDir, { recursive: true });

      fs.writeFileSync(path.join(folderDir, 'readme.txt'), 'root-readme-body');
      fs.writeFileSync(path.join(folderDir, '.env'), 'SECRET=1');
      fs.writeFileSync(
        path.join(folderDir, 'targeted.txt'),
        'private-targeted',
      );
      fs.writeFileSync(path.join(subDir, 'guide.md'), '# Nested Guide');
      fs.writeFileSync(path.join(hiddenDir, 'nope.txt'), 'hidden');
      fs.writeFileSync(
        path.join(privateOnlyDir, 'host-only.txt'),
        'host-only-secret',
      );

      // Build a minimal valid ABENC2 fixture (42-byte fixed prefix + 16-byte meta + 16-byte GCM tag + ciphertext)
      const abencBuf = Buffer.alloc(42 + 16 + 16 + 24);
      abencBuf.write('ABENC2', 0, 'ascii');
      abencBuf.writeUInt32BE(64 * 1024, 34); // chunkSize
      abencBuf.writeUInt32BE(16, 38); // metaLen
      abencBuf.fill(0x41, 42, 74);
      abencBuf.fill(0x42, 74);
      fs.writeFileSync(path.join(subDir, 'vault.txt.abenc'), abencBuf);

      // External file + symlink escaping the shared folder root
      const outsidePath = path.join(UPLOADS_DIR, 'outside-secret.txt');
      fs.writeFileSync(outsidePath, 'outside-do-not-leak');
      const escapeLink = path.join(folderDir, 'escape.txt');
      try {
        fs.symlinkSync(outsidePath, escapeLink);
      } catch {}

      // Mark targeted files in stateStore using normalized keys (case-safe on macOS/Windows)
      stateStore.setTargetedFile('BrowseRoot/targeted.txt', {
        recipientIds: ['dev_alice'],
      });
      stateStore.setTargetedFile('BrowseRoot/private-only/host-only.txt', {
        recipientIds: ['dev_alice'],
      });

      // Create PIN-protected shared folder link
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: folderName,
          requirePin: true,
          pin: '4321',
          maxDownloads: 3,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Entries without PIN -> 401
      const noPinEntries = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/entries`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(noPinEntries.status, 401);

      // Verify PIN
      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '4321' }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();
      const guestHeaders = {
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-share-access': accessToken,
      };

      // Root entries: directories first, excludes hidden/targeted/private-only/symlink
      const rootRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/entries`,
        { headers: guestHeaders },
      );
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get('cache-control') || '', /no-store/);
      const rootData = await rootRes.json();
      assert.equal(rootData.rootName, folderName);
      assert.equal(rootData.path, '');
      assert.equal(rootData.itemIndex, null);
      assert.deepEqual(
        rootData.entries.map((e) => ({
          name: e.name,
          path: e.path,
          isDirectory: e.isDirectory,
        })),
        [
          { name: 'docs', path: 'docs', isDirectory: true },
          { name: 'readme.txt', path: 'readme.txt', isDirectory: false },
        ],
      );
      assert.equal(rootData.entries[0].fileCount, 2);

      // Nested entries under docs
      const nestedRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/entries?path=docs`,
        { headers: guestHeaders },
      );
      assert.equal(nestedRes.status, 200);
      const nestedData = await nestedRes.json();
      assert.equal(nestedData.path, 'docs');
      assert.deepEqual(
        nestedData.entries.map((e) => e.path),
        ['docs/guide.md', 'docs/vault.txt.abenc'],
      );

      // Reject path traversal, backslashes, absolute paths, null bytes, dotfiles, and symlink escapes
      for (const badPath of [
        '../outside-secret.txt',
        'docs/../../outside-secret.txt',
        'docs\\guide.md',
        '/etc/passwd',
        'bad\0name',
        '.env',
        '.hidden-dir',
        'escape.txt',
      ]) {
        const badEntries = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/entries?path=${encodeURIComponent(badPath)}`,
          { headers: guestHeaders },
        );
        assert.ok(
          [400, 403, 404].includes(badEntries.status),
          `entries should reject ${badPath}, got ${badEntries.status}`,
        );
        const badDl = await fetch(
          `${url}/api/share/${encodeURIComponent(created.token)}/download?path=${encodeURIComponent(badPath)}`,
          { headers: guestHeaders },
        );
        assert.ok(
          [400, 403, 404].includes(badDl.status),
          `download should reject ${badPath}, got ${badDl.status}`,
        );
      }

      // Targeted file returns 404 on download, preview, and encrypted-header
      const targetedDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?path=${encodeURIComponent('targeted.txt')}`,
        { headers: guestHeaders },
      );
      assert.equal(targetedDl.status, 404);

      // Preview blocked when maxDownloads is set (403)
      const cappedPreview = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/preview?path=${encodeURIComponent('docs/guide.md')}`,
        { headers: guestHeaders },
      );
      assert.equal(cappedPreview.status, 403);

      // Encrypted header HEAD and GET for nested .abenc do not consume download quota
      const hdrHead = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header?path=${encodeURIComponent('docs/vault.txt.abenc')}`,
        { method: 'HEAD', headers: guestHeaders },
      );
      assert.equal(hdrHead.status, 200);
      assert.equal(hdrHead.headers.get('content-length'), '58');

      const hdrGet = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/encrypted-header?path=${encodeURIComponent('docs/vault.txt.abenc')}`,
        { headers: guestHeaders },
      );
      assert.equal(hdrGet.status, 200);
      const hdrBytes = Buffer.from(await hdrGet.arrayBuffer());
      assert.equal(hdrBytes.length, 58);
      assert.equal(hdrBytes.subarray(0, 6).toString('ascii'), 'ABENC2');

      // HEAD download for single file does not consume quota
      const headDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?path=${encodeURIComponent('docs/guide.md')}`,
        { method: 'HEAD', headers: guestHeaders },
      );
      assert.equal(headDl.status, 200);
      assert.equal(
        headDl.headers.get('content-length'),
        String('# Nested Guide'.length),
      );

      // GET download for single file streams exact content and consumes 1 quota unit
      const fileDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?path=${encodeURIComponent('docs/guide.md')}`,
        { headers: guestHeaders },
      );
      assert.equal(fileDl.status, 200);
      assert.equal(await fileDl.text(), '# Nested Guide');
      assert.match(
        fileDl.headers.get('content-disposition') || '',
        /guide\.md/,
      );

      // Full folder ZIP download still works when path is omitted
      const zipDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download`,
        { headers: guestHeaders },
      );
      assert.equal(zipDl.status, 200);
      assert.match(zipDl.headers.get('content-type') || '', /application\/zip/);

      // Unlimited link supports GET & HEAD preview for nested non-encrypted file, rejects .abenc preview
      const unlimRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          paths: [folderName, 'outside-secret.txt'],
        }),
      });
      assert.equal(unlimRes.status, 201);
      const bundle = await unlimRes.json();

      // Bundle entries without ?item= returns 400
      const bundleNoItem = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/entries`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(bundleNoItem.status, 400);

      // Bundle entries on non-directory item returns 400
      const bundleFileItem = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/entries?item=1`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(bundleFileItem.status, 400);

      // Bundle entries on folder item=0 succeeds
      const bundleFolderEntries = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/entries?item=0&path=docs`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(bundleFolderEntries.status, 200);
      const bundleFolderData = await bundleFolderEntries.json();
      assert.equal(bundleFolderData.itemIndex, 0);
      assert.equal(bundleFolderData.entries.length, 2);

      // Preview HEAD and GET on bundle folder child file succeed
      const prevHead = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/preview?item=0&path=${encodeURIComponent('docs/guide.md')}`,
        { method: 'HEAD', headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(prevHead.status, 200);

      const prevGet = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/preview?item=0&path=${encodeURIComponent('docs/guide.md')}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(prevGet.status, 200);
      assert.equal(await prevGet.text(), '# Nested Guide');

      // Preview of nested .abenc returns 403
      const prevAbenc = await fetch(
        `${url}/api/share/${encodeURIComponent(bundle.token)}/preview?item=0&path=${encodeURIComponent('docs/vault.txt.abenc')}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(prevAbenc.status, 403);
    });
  });

  it('scopes host approval tokens to the requested subPath inside a shared folder', async () => {
    await withServer(async (url) => {
      const dirPath = path.join(UPLOADS_DIR, 'ApprovalFolder');
      fs.mkdirSync(dirPath, { recursive: true });
      fs.writeFileSync(path.join(dirPath, 'a.txt'), 'alpha-file');
      fs.writeFileSync(path.join(dirPath, 'b.txt'), 'beta-file');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'ApprovalFolder',
          autoAccept: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Request access specifically for a.txt
      const reqRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ action: 'download', path: 'a.txt' }),
        },
      );
      assert.equal(reqRes.status, 202);
      const reqData = await reqRes.json();

      // Host approves
      const decRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(created.id)}/requests/${encodeURIComponent(reqData.requestId)}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      assert.equal(decRes.status, 200);

      const statusRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(reqData.requestId)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      const { approvalToken } = await statusRes.json();
      assert.ok(approvalToken);

      // Reusing a.txt approval token for b.txt -> 403
      const wrongFileRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?path=b.txt&approval=${encodeURIComponent(approvalToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(wrongFileRes.status, 403);

      // Reusing a.txt approval token for full folder ZIP -> 403
      const wrongZipRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?approval=${encodeURIComponent(approvalToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(wrongZipRes.status, 403);

      // Using a.txt approval token for a.txt -> 200
      const okRes = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?path=a.txt&approval=${encodeURIComponent(approvalToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), 'alpha-file');
    });
  });
});
