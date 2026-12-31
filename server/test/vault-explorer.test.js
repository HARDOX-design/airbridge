const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-vault-explorer-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.DISABLE_HTTPS = '1';

const { app, server, stateStore, UPLOADS_DIR } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');
const {
  clearShareLinks,
  createShareLink,
  getShareLinkById,
} = require('../security/shareLinks');

let testServer;
let baseUrl;

async function ensureServer() {
  if (testServer) return baseUrl;
  testServer = http.createServer(app);
  await new Promise((resolve) => {
    testServer.listen(0, '127.0.0.1', resolve);
  });
  const port = testServer.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  return baseUrl;
}

after(async () => {
  clearShareLinks();
  if (testServer) {
    testServer.closeAllConnections?.();
    await new Promise((resolve) => testServer.close(resolve));
  }
  if (server && server.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Unified Recursive Vault Explorer API (Node.js)', () => {
  it('lists direct children including empty subfolders at arbitrary depth via GET /api/files?dir=...', async () => {
    const url = await ensureServer();
    fs.mkdirSync(path.join(UPLOADS_DIR, 'proj', 'empty-sub'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(UPLOADS_DIR, 'proj', 'assets', 'icons'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(UPLOADS_DIR, 'proj', 'readme.md'), 'hello');
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'proj', 'assets', 'logo.png'),
      'pngdata',
    );
    fs.writeFileSync(path.join(UPLOADS_DIR, 'proj', '.hidden'), 'secret');

    const res = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('proj')}`,
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.dir, 'proj');
    const names = data.files.map((f) => f.name).sort();
    assert.deepEqual(names, ['assets', 'empty-sub', 'readme.md']);

    const emptySub = data.files.find((f) => f.name === 'empty-sub');
    assert.equal(emptySub.isDirectory, true);
    assert.equal(emptySub.relPath, 'proj/empty-sub');
    assert.equal(emptySub.fileCount, 0);
    assert.equal(emptySub.path, '/api/download-folder/proj/empty-sub');

    const readme = data.files.find((f) => f.name === 'readme.md');
    assert.equal(readme.isDirectory, false);
    assert.equal(readme.relPath, 'proj/readme.md');
    assert.equal(readme.path, '/api/files/proj/readme.md');

    // Deep nested listing
    const deepRes = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('proj/assets')}`,
    );
    assert.equal(deepRes.status, 200);
    const deepData = await deepRes.json();
    assert.equal(deepData.dir, 'proj/assets');
    assert.deepEqual(deepData.files.map((f) => f.name).sort(), [
      'icons',
      'logo.png',
    ]);

    // Reject traversal, hidden segments, and non-directory targets
    const travRes = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('../outside')}`,
    );
    assert.equal(travRes.status, 403);

    const hiddenRes = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('proj/.hidden')}`,
    );
    assert.equal(hiddenRes.status, 403);

    const fileAsDirRes = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('proj/readme.md')}`,
    );
    assert.equal(fileAsDirRes.status, 400);

    const missingRes = await fetch(
      `${url}/api/files?dir=${encodeURIComponent('proj/does-not-exist')}`,
    );
    assert.equal(missingRes.status, 404);
  });

  it('creates subfolders via POST /api/files/mkdir and enforces room allowUploads and validation', async () => {
    const url = await ensureServer();

    // Create at root
    const rootRes = await fetch(`${url}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'workspace' }),
    });
    assert.equal(rootRes.status, 201);
    const rootData = await rootRes.json();
    assert.equal(rootData.path, 'workspace');
    assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'workspace')), true);

    // Create nested subfolder
    const nestedRes = await fetch(`${url}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: 'workspace', name: 'docs' }),
    });
    assert.equal(nestedRes.status, 201);
    const nestedData = await nestedRes.json();
    assert.equal(nestedData.path, 'workspace/docs');
    assert.equal(
      fs.existsSync(path.join(UPLOADS_DIR, 'workspace', 'docs')),
      true,
    );

    // Conflict on duplicate
    const dupRes = await fetch(`${url}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: 'workspace', name: 'docs' }),
    });
    assert.equal(dupRes.status, 409);

    // Reject hidden dot-prefixed name
    const hiddenRes = await fetch(`${url}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: 'workspace', name: '.secret' }),
    });
    assert.equal(hiddenRes.status, 400);

    // Reject traversal parent
    const travRes = await fetch(`${url}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: '../escape', name: 'bad' }),
    });
    assert.equal(travRes.status, 403);

    // Enforce roomSettings.allowUploads = false for non-host peer
    const prevAllow = stateStore.getState().roomSettings.allowUploads;
    stateStore.getState().roomSettings.allowUploads = false;
    try {
      const peerRes = await fetch(`${url}/api/files/mkdir`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ dir: 'workspace', name: 'blocked' }),
      });
      assert.equal(peerRes.status, 403);
    } finally {
      stateStore.getState().roomSettings.allowUploads = prevAllow;
    }
  });

  it('moves files and folders via POST /api/files/move, migrating targeted rules & share links, and rejecting self/descendant/unauthorized moves', async () => {
    const url = await ensureServer();
    clearShareLinks();

    fs.mkdirSync(path.join(UPLOADS_DIR, 'srcDir', 'childDir'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(UPLOADS_DIR, 'destDir'), { recursive: true });
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'srcDir', 'note.txt'),
      'important note',
    );
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'srcDir', 'childDir', 'deep.txt'),
      'deep content',
    );

    // Attach targeted recipient rule & active share link to srcDir/note.txt
    stateStore.setTargetedFile('srcDir/note.txt', {
      recipientIds: ['peer-allowed'],
    });
    const createdLink = createShareLink({
      relPath: 'srcDir/note.txt',
      name: 'note.txt',
      isDirectory: false,
      size: 14,
      mode: 'send',
      createdBy: { deviceId: 'host', deviceName: 'Host', isHost: true },
    });
    assert.ok(createdLink && createdLink.id);

    // Unauthorized peer cannot move targeted file
    const deniedToken = issueDeviceToken('peer-denied');
    const deniedRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-id': 'peer-denied',
        'x-airbridge-device-token': deniedToken,
      },
      body: JSON.stringify({
        sourcePath: 'srcDir/note.txt',
        targetDir: 'destDir',
      }),
    });
    assert.equal(deniedRes.status, 403);

    // Reject moving a folder into itself or its own descendant
    const selfRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'srcDir', targetDir: 'srcDir' }),
    });
    assert.equal(selfRes.status, 400);

    const descRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePath: 'srcDir',
        targetDir: 'srcDir/childDir',
      }),
    });
    assert.equal(descRes.status, 400);

    // Reject Vault escape
    const escapeRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePath: 'srcDir/note.txt',
        targetDir: '../../tmp',
      }),
    });
    assert.equal(escapeRes.status, 403);

    // Move file into destDir
    const moveFileRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePath: 'srcDir/note.txt',
        targetDir: 'destDir',
      }),
    });
    assert.equal(moveFileRes.status, 200);
    const moveFileData = await moveFileRes.json();
    assert.equal(moveFileData.oldPath, 'srcDir/note.txt');
    assert.equal(moveFileData.newPath, 'destDir/note.txt');
    assert.equal(
      fs.existsSync(path.join(UPLOADS_DIR, 'destDir', 'note.txt')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(UPLOADS_DIR, 'srcDir', 'note.txt')),
      false,
    );

    // Verify targeted rule migrated
    assert.equal(stateStore.getTargetedFile('srcDir/note.txt'), null);
    const migratedTarget = stateStore.getTargetedFile('destDir/note.txt');
    assert.ok(migratedTarget);
    assert.deepEqual(migratedTarget.recipientIds, ['peer-allowed']);

    // Verify active share link migrated (not revoked)
    const linkAfter = getShareLinkById(createdLink.id);
    assert.ok(linkAfter);
    assert.equal(linkAfter.revoked, false);
    assert.equal(linkAfter.relPath, 'destDir/note.txt');

    // Move folder srcDir into destDir
    const moveDirRes = await fetch(`${url}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'srcDir', targetDir: 'destDir' }),
    });
    assert.equal(moveDirRes.status, 200);
    assert.equal(
      fs.existsSync(
        path.join(UPLOADS_DIR, 'destDir', 'srcDir', 'childDir', 'deep.txt'),
      ),
      true,
    );

    // Bulk delete nested paths
    const bulkDelRes = await fetch(`${url}/api/files/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paths: ['destDir/note.txt', 'destDir/srcDir/childDir/deep.txt'],
      }),
    });
    assert.equal(bulkDelRes.status, 200);
    assert.equal(
      fs.existsSync(path.join(UPLOADS_DIR, 'destDir', 'note.txt')),
      false,
    );
    assert.equal(
      fs.existsSync(
        path.join(UPLOADS_DIR, 'destDir', 'srcDir', 'childDir', 'deep.txt'),
      ),
      false,
    );
  });
});
