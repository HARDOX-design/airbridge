const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-vault-features-'),
);
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads_a');
process.env.NODE_ENV = 'test';

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { StateStore } = require('../lib/stateStore');
const { createStorageManager } = require('../lib/storageManager');
const { placeParallelFileWithPolicy } = require('../lib/collisionPolicy');
const { createFilesRouter } = require('../routes/files');
const serverModule = require('../index');

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function hostHeaders(extra = {}) {
  return {
    'x-airbridge-host-token': BOOT_HOST_SECRET,
    ...extra,
  };
}

function peerHeaders(deviceId, extra = {}) {
  return {
    'x-airbridge-simulated-peer': '1',
    'x-airbridge-device-id': deviceId,
    ...extra,
  };
}

async function uploadFile(
  baseUrl,
  relPath,
  content,
  { headers = {}, recipients = null } = {},
) {
  const form = new FormData();
  form.append('paths', JSON.stringify([relPath]));
  if (recipients) {
    form.append('recipients', JSON.stringify(recipients));
  }
  form.append(
    'files',
    new Blob([content], { type: 'text/plain' }),
    path.basename(relPath),
  );
  return fetch(`${baseUrl}/api/upload`, {
    method: 'POST',
    headers,
    body: form,
  });
}

async function uploadParallelChunk(
  baseUrl,
  {
    fileId,
    chunkIndex = 0,
    totalChunks = 1,
    chunkSize = null,
    fileSize = null,
    relativePath,
    payload,
    headers = {},
  },
) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const form = new FormData();
  form.append('fileId', fileId);
  form.append('chunkIndex', String(chunkIndex));
  form.append('totalChunks', String(totalChunks));
  form.append('chunkSize', String(chunkSize ?? buf.length));
  form.append('fileSize', String(fileSize ?? buf.length));
  form.append('filename', path.basename(relativePath));
  form.append('relativePath', relativePath);
  form.append('chunk', new Blob([buf]), path.basename(relativePath));
  return fetch(`${baseUrl}/api/upload-parallel`, {
    method: 'POST',
    headers,
    body: form,
  });
}

describe('Dynamic host save folder, collision policies, and inline rename', () => {
  it('switches save folder at runtime, persists across restart, rejects invalid paths, and blocks non-host peers', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const originalDir = serverModule.UPLOADS_DIR;
    const altDir = path.join(TEST_ROOT_DIR, 'uploads_b');
    fs.mkdirSync(altDir, { recursive: true });
    const regularFile = path.join(TEST_ROOT_DIR, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello');
    const symlinkDir = path.join(TEST_ROOT_DIR, 'symlink_dir');
    fs.symlinkSync(altDir, symlinkDir);

    try {
      // Non-host peer receives 403
      const peerRes = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_1', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ destination: altDir }),
      });
      assert.equal(peerRes.status, 403);

      // Invalid paths return 400
      const missingRes = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          destination: path.join(TEST_ROOT_DIR, 'does-not-exist'),
        }),
      });
      assert.equal(missingRes.status, 400);

      const fileRes = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: regularFile }),
      });
      assert.equal(fileRes.status, 400);

      const symlinkRes = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: symlinkDir }),
      });
      assert.equal(symlinkRes.status, 400);

      // Host switches save folder
      const switchRes = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: altDir }),
      });
      assert.equal(switchRes.status, 200);
      const switchData = await switchRes.json();
      assert.equal(switchData.success, true);
      assert.equal(
        fs.realpathSync(serverModule.UPLOADS_DIR),
        fs.realpathSync(altDir),
      );

      // Verify /api/info reflects updated downloadsDir
      const infoRes = await fetch(`${baseUrl}/api/info`, {
        headers: hostHeaders(),
      });
      assert.equal(infoRes.status, 200);
      const infoData = await infoRes.json();
      assert.equal(infoData.downloadsDir, switchData.downloadsDir);

      // Verify new upload lands in altDir
      const upRes = await uploadFile(baseUrl, 'in_alt_dir.txt', 'hello alt', {
        headers: hostHeaders(),
      });
      assert.equal(upRes.status, 200);
      assert.equal(
        fs.readFileSync(path.join(altDir, 'in_alt_dir.txt'), 'utf8'),
        'hello alt',
      );

      // Verify persistence across StateStore + StorageManager restart
      await stateStore.flush();
      const reloadedStore = new StateStore({
        appDataDir: process.env.AIRBRIDGE_DATA_DIR,
      });
      const reloadedStorage = createStorageManager({
        defaultDir: originalDir,
        fallbackDir: originalDir,
        stateStore: reloadedStore,
      });
      assert.equal(
        fs.realpathSync(reloadedStorage.getUploadsDir()),
        fs.realpathSync(altDir),
      );
    } finally {
      // Switch back to originalDir for subsequent tests
      await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: originalDir }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('closes old fs.watch handle on folder switch and watches new directory', async () => {
    const dirA = path.join(TEST_ROOT_DIR, 'watch_a');
    const dirB = path.join(TEST_ROOT_DIR, 'watch_b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const localStore = new StateStore({
      appDataDir: path.join(TEST_ROOT_DIR, 'watch_state'),
    });
    const localStorage = createStorageManager({
      defaultDir: dirA,
      fallbackDir: dirA,
      stateStore: localStore,
    });

    const watchers = [];
    const broadcasts = [];
    const mockWatch = (targetDir, _opts, cb) => {
      const entry = { dir: targetDir, cb, closed: false };
      const handle = {
        close() {
          entry.closed = true;
        },
        unref() {},
      };
      watchers.push(entry);
      return handle;
    };

    const router = createFilesRouter({
      getUploadsDir: () => localStorage.getUploadsDir(),
      storageManager: localStorage,
      CHUNKS_TEMP_DIR: path.join(TEST_ROOT_DIR, 'watch_chunks'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      broadcastFilesUploaded: () => {},
      broadcast: (msg) => broadcasts.push(msg),
      isMac: false,
      isWindows: false,
      stateStore: localStore,
      watchVault: mockWatch,
      vaultWatchDebounceMs: 10,
    });

    const localApp = express();
    localApp.use(express.json());
    localApp.use('/api', router);
    const srv = http.createServer(localApp);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));

    try {
      assert.equal(watchers.length, 1);
      assert.equal(fs.realpathSync(watchers[0].dir), fs.realpathSync(dirA));
      assert.equal(watchers[0].closed, false);

      const res = await fetch(
        `http://127.0.0.1:${srv.address().port}/api/vault/destination`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ destination: dirB }),
        },
      );
      assert.equal(res.status, 200);

      assert.equal(watchers[0].closed, true);
      assert.equal(watchers.length, 2);
      assert.equal(fs.realpathSync(watchers[1].dir), fs.realpathSync(dirB));
      assert.equal(watchers[1].closed, false);

      // Wait > 400ms past lastHttpMutationAt so watcher event is not suppressed
      await new Promise((r) => setTimeout(r, 450));
      broadcasts.length = 0;

      // Simulate external file drop in dirB
      fs.writeFileSync(path.join(dirB, 'dropped_external.txt'), 'hi');
      watchers[1].cb('rename', 'dropped_external.txt');
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(
        broadcasts.some((m) => m.type === 'vault_changed'),
        true,
      );
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('lets in-flight parallel chunked uploads finish cleanly in their original directory across a folder switch', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const originalDir = serverModule.UPLOADS_DIR;
    const switchedDir = path.join(TEST_ROOT_DIR, 'uploads_switched_inflight');
    fs.mkdirSync(switchedDir, { recursive: true });

    try {
      // Start chunk 0 in originalDir
      const c0 = await uploadParallelChunk(baseUrl, {
        fileId: 'inflight_switch_1',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        fileSize: 8,
        relativePath: 'inflight_test.txt',
        payload: 'AAAA',
        headers: hostHeaders(),
      });
      assert.equal(c0.status, 200);

      // Host switches save folder mid-transfer
      const sw = await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: switchedDir }),
      });
      assert.equal(sw.status, 200);

      // Chunk 1 finishes cleanly in originalDir
      const c1 = await uploadParallelChunk(baseUrl, {
        fileId: 'inflight_switch_1',
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        fileSize: 8,
        relativePath: 'inflight_test.txt',
        payload: 'BBBB',
        headers: hostHeaders(),
      });
      assert.equal(c1.status, 200);
      const c1Data = await c1.json();
      assert.equal(c1Data.completed, true);
      assert.equal(
        fs.readFileSync(path.join(originalDir, 'inflight_test.txt'), 'utf8'),
        'AAAABBBB',
      );
    } finally {
      await fetch(`${baseUrl}/api/vault/destination`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ destination: originalDir }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('enforces collisionPolicy (auto_suffix, overwrite, skip) across /api/upload and /api/upload-parallel and blocks non-host policy changes', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const uploadsDir = serverModule.UPLOADS_DIR;

    try {
      // Non-host peer receives 403 when updating collisionPolicy
      const peerPolicyRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_policy', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ collisionPolicy: 'overwrite' }),
      });
      assert.equal(peerPolicyRes.status, 403);

      // Invalid policy returns 400
      const invalidRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ collisionPolicy: 'delete_all' }),
      });
      assert.equal(invalidRes.status, 400);

      // Default auto_suffix: nested folder collisions via /api/upload and /api/upload-parallel create suffixed copies
      assert.equal(
        stateStore.getState().roomSettings.collisionPolicy,
        'auto_suffix',
      );

      const seed = await uploadFile(baseUrl, 'docs/report.pdf', 'v1_original', {
        headers: hostHeaders(),
      });
      assert.equal(seed.status, 200);

      const dupStandard = await uploadFile(
        baseUrl,
        'docs/report.pdf',
        'v2_standard',
        { headers: hostHeaders() },
      );
      assert.equal(dupStandard.status, 200);
      const dupStandardData = await dupStandard.json();
      assert.equal(dupStandardData.files[0].name, 'report (2).pdf');
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'docs', 'report.pdf'), 'utf8'),
        'v1_original',
      );
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'docs', 'report (2).pdf'),
          'utf8',
        ),
        'v2_standard',
      );

      const dupParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'nested_autosuffix_1',
        relativePath: 'docs/report.pdf',
        payload: 'v3_parallel',
        headers: hostHeaders(),
      });
      assert.equal(dupParallel.status, 200);
      const dupParallelData = await dupParallel.json();
      assert.equal(dupParallelData.file.name, 'report (3).pdf');
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'docs', 'report (3).pdf'),
          'utf8',
        ),
        'v3_parallel',
      );

      // Switch to skip policy
      const skipSetting = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ collisionPolicy: 'skip' }),
      });
      assert.equal(skipSetting.status, 200);

      const skipStandard = await uploadFile(
        baseUrl,
        'docs/report.pdf',
        'should_skip_1',
        { headers: hostHeaders() },
      );
      assert.equal(skipStandard.status, 200);
      const skipStandardData = await skipStandard.json();
      assert.equal(skipStandardData.files.length, 0);
      assert.equal(skipStandardData.skippedFiles.length, 1);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'docs', 'report.pdf'), 'utf8'),
        'v1_original',
      );

      const skipParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'nested_skip_1',
        relativePath: 'docs/report.pdf',
        payload: 'should_skip_2',
        headers: hostHeaders(),
      });
      assert.equal(skipParallel.status, 200);
      const skipParallelData = await skipParallel.json();
      assert.equal(skipParallelData.skipped, true);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'docs', 'report.pdf'), 'utf8'),
        'v1_original',
      );

      // Switch to overwrite policy
      const overwriteSetting = await fetch(
        `${baseUrl}/api/office/room-settings`,
        {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ collisionPolicy: 'overwrite' }),
        },
      );
      assert.equal(overwriteSetting.status, 200);

      const owStandard = await uploadFile(
        baseUrl,
        'docs/report.pdf',
        'v4_overwritten',
        { headers: hostHeaders() },
      );
      assert.equal(owStandard.status, 200);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'docs', 'report.pdf'), 'utf8'),
        'v4_overwritten',
      );

      const owParallel = await uploadParallelChunk(baseUrl, {
        fileId: 'nested_overwrite_1',
        relativePath: 'docs/report.pdf',
        payload: 'v5_overwritten_parallel',
        headers: hostHeaders(),
      });
      assert.equal(owParallel.status, 200);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'docs', 'report.pdf'), 'utf8'),
        'v5_overwritten_parallel',
      );
    } finally {
      await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ collisionPolicy: 'auto_suffix' }),
      });
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('renames root files, root folders, and nested items, migrates targetedFiles keys, and enforces security guardrails', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const uploadsDir = serverModule.UPLOADS_DIR;

    try {
      // Seed root file, folder with nested targeted file, and collision target
      fs.writeFileSync(path.join(uploadsDir, 'draft.txt'), 'draft_content');
      fs.writeFileSync(
        path.join(uploadsDir, 'existing.txt'),
        'existing_content',
      );
      fs.mkdirSync(path.join(uploadsDir, 'ProjectA'), { recursive: true });
      fs.writeFileSync(
        path.join(uploadsDir, 'ProjectA', 'spec.md'),
        'spec_content',
      );

      stateStore.setTargetedFile('draft.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: 5,
        downloadCount: 1,
        expiresAt: null,
      });
      stateStore.setTargetedFile('ProjectA/spec.md', {
        recipientIds: ['dev_alice'],
        maxDownloads: 3,
        downloadCount: 0,
        expiresAt: null,
      });

      // Unauthorized peer cannot rename Alice's targeted file
      const unauthRename = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: peerHeaders('dev_bob', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'draft.txt', newName: 'hijacked.txt' }),
      });
      assert.equal(unauthRename.status, 403);

      // Guardrails: reject hidden dotfiles, path separators, traversal, and collisions
      const dotRes = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'draft.txt', newName: '.secret' }),
      });
      assert.equal(dotRes.status, 400);

      const sepRes = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'draft.txt', newName: 'sub/name.txt' }),
      });
      assert.equal(sepRes.status, 400);

      for (const badName of [
        '',
        '   ',
        'a'.repeat(256),
        'bad\x07name.txt',
        'draft.',
        'CON.txt',
        'nul',
      ]) {
        const badRes = await fetch(`${baseUrl}/api/files/rename`, {
          method: 'POST',
          headers: hostHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ path: 'draft.txt', newName: badName }),
        });
        assert.equal(
          badRes.status,
          400,
          `Expected 400 for rename newName=${JSON.stringify(badName)}`,
        );
      }

      const travRes = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: '../outside.txt', newName: 'bad.txt' }),
      });
      assert.equal(travRes.status, 403);

      const collisionRes = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'draft.txt', newName: 'existing.txt' }),
      });
      assert.equal(collisionRes.status, 409);

      // Symlink source is blocked
      const outsideTarget = path.join(TEST_ROOT_DIR, 'outside_secret.txt');
      fs.writeFileSync(outsideTarget, 'secret');
      fs.symlinkSync(outsideTarget, path.join(uploadsDir, 'sym_file.txt'));
      const symRes = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: 'sym_file.txt',
          newName: 'renamed_sym.txt',
        }),
      });
      assert.equal(symRes.status, 403);

      // Rename root file and verify targetedFiles migration
      const rootRename = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'draft.txt', newName: 'final_draft.txt' }),
      });
      assert.equal(rootRename.status, 200);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'draft.txt')), false);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'final_draft.txt'), 'utf8'),
        'draft_content',
      );
      assert.equal(stateStore.getTargetedFile('draft.txt'), null);
      assert.deepEqual(
        stateStore.getTargetedFile('final_draft.txt').recipientIds,
        ['dev_alice'],
      );

      // Rename nested file and verify targetedFiles migration
      const nestedRename = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: 'ProjectA/spec.md',
          newName: 'roadmap.md',
        }),
      });
      assert.equal(nestedRename.status, 200);
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'ProjectA', 'roadmap.md'),
          'utf8',
        ),
        'spec_content',
      );
      assert.equal(stateStore.getTargetedFile('ProjectA/spec.md'), null);
      assert.deepEqual(
        stateStore.getTargetedFile('ProjectA/roadmap.md').recipientIds,
        ['dev_alice'],
      );

      // Rename root folder and verify descendant targetedFiles migration
      const folderRename = await fetch(`${baseUrl}/api/files/rename`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: 'ProjectA', newName: 'ProjectB' }),
      });
      assert.equal(folderRename.status, 200);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'ProjectA')), false);
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'ProjectB', 'roadmap.md'),
          'utf8',
        ),
        'spec_content',
      );
      assert.equal(stateStore.getTargetedFile('ProjectA/roadmap.md'), null);
      assert.deepEqual(
        stateStore.getTargetedFile('ProjectB/roadmap.md').recipientIds,
        ['dev_alice'],
      );
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('uses async suffix selection and propagates non-ENOENT access errors on EXDEV fallback in placeParallelFileWithPolicy', async () => {
    const exdevRoot = path.join(TEST_ROOT_DIR, 'exdev_fallback');
    const targetDir = path.join(exdevRoot, 'nested');
    fs.mkdirSync(targetDir, { recursive: true });

    fs.writeFileSync(path.join(targetDir, 'report.pdf'), 'v1');
    fs.writeFileSync(path.join(targetDir, 'report (2).pdf'), 'v2');

    const partPath = path.join(exdevRoot, 'upload.part');
    fs.writeFileSync(partPath, 'v3_exdev');

    const originalLink = fs.promises.link;
    const originalExistsSync = fs.existsSync;
    const originalAccess = fs.promises.access;
    const originalRename = fs.promises.rename;
    let existsSyncCalls = 0;

    try {
      fs.promises.link = async () => {
        const err = new Error('cross-device link not permitted');
        err.code = 'EXDEV';
        throw err;
      };
      fs.existsSync = (...args) => {
        existsSyncCalls += 1;
        return originalExistsSync.apply(fs, args);
      };

      const result = await placeParallelFileWithPolicy({
        uploadsRoot: exdevRoot,
        partPath,
        targetDir,
        baseName: 'report.pdf',
        finalDest: path.join(targetDir, 'report.pdf'),
        policy: 'auto_suffix',
      });

      const expectedPath = path.resolve(targetDir, 'report (3).pdf');
      assert.deepEqual(result, {
        finalDest: expectedPath,
        skipped: false,
        suffixed: true,
      });
      assert.equal(existsSyncCalls, 0);
      assert.equal(fs.readFileSync(expectedPath, 'utf8'), 'v3_exdev');
      assert.equal(originalExistsSync.call(fs, partPath), false);

      // Verify non-ENOENT errors from fs.promises.access propagate without calling rename
      const partPathErr = path.join(exdevRoot, 'upload_err.part');
      fs.writeFileSync(partPathErr, 'should_not_move');
      let renameCalls = 0;

      fs.promises.access = async () => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      };
      fs.promises.rename = async (...args) => {
        renameCalls += 1;
        return originalRename.apply(fs.promises, args);
      };

      await assert.rejects(
        () =>
          placeParallelFileWithPolicy({
            uploadsRoot: exdevRoot,
            partPath: partPathErr,
            targetDir,
            baseName: 'report.pdf',
            finalDest: path.join(targetDir, 'report.pdf'),
            policy: 'auto_suffix',
          }),
        (err) => err && err.code === 'EACCES',
      );
      assert.equal(renameCalls, 0);
      assert.equal(originalExistsSync.call(fs, partPathErr), true);
    } finally {
      fs.promises.link = originalLink;
      fs.existsSync = originalExistsSync;
      fs.promises.access = originalAccess;
      fs.promises.rename = originalRename;
    }
  });

  it('picks a folder via native picker, enforces host-only 403, single-flight 409, cancel, and headless 501', async () => {
    const pickedDir = path.join(TEST_ROOT_DIR, 'picked_folder');
    const initialDir = path.join(TEST_ROOT_DIR, 'initial_folder');
    fs.mkdirSync(pickedDir, { recursive: true });
    fs.mkdirSync(initialDir, { recursive: true });

    const localStore = new StateStore({
      appDataDir: path.join(TEST_ROOT_DIR, 'picker_state'),
    });
    const localStorage = createStorageManager({
      defaultDir: initialDir,
      fallbackDir: initialDir,
      stateStore: localStore,
    });

    let mode = 'select';
    let capturedInitial = '';
    let releaseBlock = null;
    let blockStartedResolve = null;

    const router = createFilesRouter({
      getUploadsDir: () => localStorage.getUploadsDir(),
      storageManager: localStorage,
      CHUNKS_TEMP_DIR: path.join(TEST_ROOT_DIR, 'picker_chunks'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: localStore,
      pickFolder: async (initPath) => {
        capturedInitial = initPath;
        if (mode === 'cancel') return { cancelled: true };
        if (mode === 'unavailable') return { unavailable: true };
        if (mode === 'block') {
          if (blockStartedResolve) blockStartedResolve();
          await new Promise((resolve) => {
            releaseBlock = resolve;
          });
          return { cancelled: false, path: pickedDir };
        }
        return { cancelled: false, path: `${pickedDir}${path.sep}` };
      },
    });

    const localApp = express();
    localApp.use(express.json());
    localApp.use('/api', router);
    const localServer = http.createServer(localApp);
    await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${localServer.address().port}`;

    try {
      // 1. Non-host peer rejected with 403
      const peerRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_picker', {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({}),
      });
      assert.equal(peerRes.status, 403);

      // Missing host token rejected with 403
      const noTokenRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(noTokenRes.status, 403);

      // 2. Folder selection returns sanitized path and forwards existing initialPath
      const selectRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ initialPath: initialDir }),
      });
      assert.equal(selectRes.status, 200);
      const selectData = await selectRes.json();
      assert.equal(selectData.success, true);
      assert.equal(selectData.cancelled, false);
      assert.equal(selectData.path, pickedDir);
      assert.equal(capturedInitial, path.resolve(initialDir));

      // 3. Cancellation returns cancelled: true with no path
      mode = 'cancel';
      const cancelRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      assert.equal(cancelRes.status, 200);
      const cancelData = await cancelRes.json();
      assert.deepEqual(cancelData, { success: true, cancelled: true });

      // 4. Headless / unavailable returns HTTP 501 FEATURE_UNAVAILABLE
      mode = 'unavailable';
      const unavailRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      assert.equal(unavailRes.status, 501);
      const unavailData = await unavailRes.json();
      assert.equal(unavailData.code, 'FEATURE_UNAVAILABLE');

      // 5. Concurrent picker returns 409 Conflict
      mode = 'block';
      const blockStarted = new Promise((resolve) => {
        blockStartedResolve = resolve;
      });
      const firstPromise = fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      await blockStarted;

      const concurrentRes = await fetch(`${baseUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      assert.equal(concurrentRes.status, 409);

      releaseBlock();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 200);
    } finally {
      localServer.closeAllConnections?.();
      await new Promise((resolve) => localServer.close(resolve));
    }

    // 6. Default headless Linux fallback returns 501 FEATURE_UNAVAILABLE when DISPLAY/WAYLAND_DISPLAY unset
    const origDisplay = process.env.DISPLAY;
    const origWayland = process.env.WAYLAND_DISPLAY;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;

    const headlessRouter = createFilesRouter({
      getUploadsDir: () => localStorage.getUploadsDir(),
      storageManager: localStorage,
      CHUNKS_TEMP_DIR: path.join(TEST_ROOT_DIR, 'picker_chunks_headless'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: localStore,
    });
    const headlessApp = express();
    headlessApp.use(express.json());
    headlessApp.use('/api', headlessRouter);
    const headlessServer = http.createServer(headlessApp);
    await new Promise((resolve) =>
      headlessServer.listen(0, '127.0.0.1', resolve),
    );
    const headlessUrl = `http://127.0.0.1:${headlessServer.address().port}`;
    try {
      const headlessRes = await fetch(`${headlessUrl}/api/vault/pick-folder`, {
        method: 'POST',
        headers: hostHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      assert.equal(headlessRes.status, 501);
      const headlessData = await headlessRes.json();
      assert.equal(headlessData.code, 'FEATURE_UNAVAILABLE');
    } finally {
      if (origDisplay !== undefined) process.env.DISPLAY = origDisplay;
      if (origWayland !== undefined) process.env.WAYLAND_DISPLAY = origWayland;
      headlessServer.closeAllConnections?.();
      await new Promise((resolve) => headlessServer.close(resolve));
    }
  });
});
