const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-multer-async-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR, BOOT_HOST_SECRET } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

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
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
  };
}

function spySyncFsOnUploads() {
  const resolvedUploads = path.resolve(UPLOADS_DIR);
  const resolvedPrefix = resolvedUploads + path.sep;
  const calls = [];

  const isUploadTarget = (target) => {
    if (typeof target !== 'string' && !Buffer.isBuffer(target)) return false;
    const resolved = path.resolve(String(target));
    return resolved === resolvedUploads || resolved.startsWith(resolvedPrefix);
  };

  const orig = {
    existsSync: fs.existsSync,
    mkdirSync: fs.mkdirSync,
    lstatSync: fs.lstatSync,
    statSync: fs.statSync,
    realpathSync: fs.realpathSync,
    realpathSyncNative: fs.realpathSync && fs.realpathSync.native,
  };

  fs.existsSync = function spyExistsSync(target, ...args) {
    if (isUploadTarget(target))
      calls.push({ fn: 'existsSync', target: String(target) });
    return orig.existsSync.call(this, target, ...args);
  };
  fs.mkdirSync = function spyMkdirSync(target, ...args) {
    if (isUploadTarget(target))
      calls.push({ fn: 'mkdirSync', target: String(target) });
    return orig.mkdirSync.call(this, target, ...args);
  };
  fs.lstatSync = function spyLstatSync(target, ...args) {
    if (isUploadTarget(target))
      calls.push({ fn: 'lstatSync', target: String(target) });
    return orig.lstatSync.call(this, target, ...args);
  };
  fs.statSync = function spyStatSync(target, ...args) {
    if (isUploadTarget(target))
      calls.push({ fn: 'statSync', target: String(target) });
    return orig.statSync.call(this, target, ...args);
  };
  const wrappedRealpathSync = function spyRealpathSync(target, ...args) {
    if (isUploadTarget(target))
      calls.push({ fn: 'realpathSync', target: String(target) });
    return orig.realpathSync.call(this, target, ...args);
  };
  if (typeof orig.realpathSyncNative === 'function') {
    wrappedRealpathSync.native = function spyRealpathSyncNative(
      target,
      ...args
    ) {
      if (isUploadTarget(target))
        calls.push({ fn: 'realpathSync.native', target: String(target) });
      return orig.realpathSyncNative.call(this, target, ...args);
    };
  }
  fs.realpathSync = wrappedRealpathSync;

  return {
    calls,
    restore() {
      fs.existsSync = orig.existsSync;
      fs.mkdirSync = orig.mkdirSync;
      fs.lstatSync = orig.lstatSync;
      fs.statSync = orig.statSync;
      fs.realpathSync = orig.realpathSync;
      if (orig.realpathSync && typeof orig.realpathSyncNative === 'function') {
        fs.realpathSync.native = orig.realpathSyncNative;
      }
    },
  };
}

describe('Async Multer diskStorage', () => {
  it('uploads 200 depth-4 nested files and overwrites them with zero sync fs calls, exact manifest ordering, and low event-loop delay', async () => {
    const { server, baseUrl } = await createServer();
    const FILE_COUNT = 200;
    const manifestPaths = [];

    const buildForm = (tag) => {
      const form = new FormData();
      const paths = [];
      for (let i = 0; i < FILE_COUNT; i++) {
        const rel = `async-bench/lvl1_${i % 5}/lvl2_${i % 4}/lvl3_${i % 3}/item_${String(i).padStart(3, '0')}.txt`;
        paths.push(rel);
      }
      form.append('paths', JSON.stringify(paths));
      for (let i = 0; i < FILE_COUNT; i++) {
        form.append(
          'files',
          new Blob([`${tag}:payload:${i}`], { type: 'text/plain' }),
          `item_${String(i).padStart(3, '0')}.txt`,
        );
      }
      return { form, paths };
    };

    const spy = spySyncFsOnUploads();
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
    stateStore.getState().roomSettings.collisionPolicy = 'overwrite';

    try {
      // Pass 1: fresh creation of 200 depth-4 nested files
      const first = buildForm('v1');
      manifestPaths.push(...first.paths);
      const res1 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: first.form,
      });
      assert.equal(res1.status, 200);
      const data1 = await res1.json();
      assert.equal(data1.success, true);
      assert.equal(data1.files.length, FILE_COUNT);

      // Pass 2: overwrite all 200 nested files (exercises canonicalizeVaultPathAsync branch)
      const second = buildForm('v2');
      const res2 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: second.form,
      });
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.success, true);
      assert.equal(data2.files.length, FILE_COUNT);

      // Also verify POST /api/upload-snap triggers zero sync fs calls
      const snapForm = new FormData();
      snapForm.append(
        'file',
        new Blob(['snap-bytes'], { type: 'image/jpeg' }),
        'snap.jpg',
      );
      const snapRes = await fetch(`${baseUrl}/api/upload-snap`, {
        method: 'POST',
        body: snapForm,
      });
      assert.equal(snapRes.status, 200);

      histogram.disable();
      assert.equal(
        spy.calls.length,
        0,
        `Expected 0 sync fs calls on uploads dir, got ${spy.calls.length}: ${JSON.stringify(spy.calls.slice(0, 5))}`,
      );

      // Verify exact manifest ordering: every file's content matches its manifest index
      for (let i = 0; i < FILE_COUNT; i++) {
        const fullPath = path.join(UPLOADS_DIR, manifestPaths[i]);
        const content = await fs.promises.readFile(fullPath, 'utf8');
        assert.equal(
          content,
          `v2:payload:${i}`,
          `Mismatch at index ${i} (${manifestPaths[i]})`,
        );
      }

      // Event loop delay should remain bounded during the 200-file async upload
      const p99Ms = histogram.percentile(99) / 1e6;
      assert.ok(
        p99Ms < 250,
        `Expected p99 event-loop delay < 250ms, got ${p99Ms.toFixed(2)}ms`,
      );
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      histogram.disable();
      spy.restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('preserves hidden-dotfile rejection, symlink rejection, root timestamp suffixing, and nested overwrite authorization', async () => {
    const { server, baseUrl } = await createServer();
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-outside-'),
    );
    const outsideFile = path.join(outsideDir, 'target.txt');
    fs.writeFileSync(outsideFile, 'outside');

    try {
      // 1. Hidden dotfile rejection -> 403
      const dotForm = new FormData();
      dotForm.append('paths', JSON.stringify(['safe-folder/.env']));
      dotForm.append('files', new Blob(['SECRET=1']), '.env');
      const dotRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: dotForm,
      });
      assert.equal(dotRes.status, 403);

      // 2. Symlink directory rejection -> 403
      const linkDir = path.join(UPLOADS_DIR, 'symlink-dir');
      fs.symlinkSync(outsideDir, linkDir, 'dir');
      const symForm = new FormData();
      symForm.append('paths', JSON.stringify(['symlink-dir/escape.txt']));
      symForm.append('files', new Blob(['escaped']), 'escape.txt');
      const symRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: symForm,
      });
      assert.equal(symRes.status, 403);
      assert.equal(fs.existsSync(path.join(outsideDir, 'escape.txt')), false);

      // 3. Root-file duplicate gets auto-suffixed under default auto_suffix policy
      const rootForm1 = new FormData();
      rootForm1.append('files', new Blob(['first']), 'dup-root.txt');
      const rootRes1 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: rootForm1,
      });
      assert.equal(rootRes1.status, 200);
      const rootData1 = await rootRes1.json();
      assert.equal(rootData1.files[0].name, 'dup-root.txt');

      const rootForm2 = new FormData();
      rootForm2.append('files', new Blob(['second']), 'dup-root.txt');
      const rootRes2 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: rootForm2,
      });
      assert.equal(rootRes2.status, 200);
      const rootData2 = await rootRes2.json();
      assert.equal(rootData2.files[0].name, 'dup-root (2).txt');

      // 4. Nested targeted overwrite authorization: Peer A uploads targeted file, Peer B is rejected with 403, Peer A can overwrite under overwrite policy
      const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
      try {
        const peerAForm = new FormData();
        peerAForm.append('paths', JSON.stringify(['priv/secret.txt']));
        peerAForm.append('recipients', JSON.stringify(['dev_async_a']));
        peerAForm.append('files', new Blob(['from-a']), 'secret.txt');
        const peerARes = await fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders('dev_async_a'),
          body: peerAForm,
        });
        assert.equal(peerARes.status, 200);

        const peerBForm = new FormData();
        peerBForm.append('paths', JSON.stringify(['priv/secret.txt']));
        peerBForm.append('files', new Blob(['from-b']), 'secret.txt');
        const peerBRes = await fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders('dev_async_b'),
          body: peerBForm,
        });
        assert.equal(peerBRes.status, 403);
        assert.equal(
          await fs.promises.readFile(
            path.join(UPLOADS_DIR, 'priv/secret.txt'),
            'utf8',
          ),
          'from-a',
        );

        const peerAOverwrite = new FormData();
        peerAOverwrite.append('paths', JSON.stringify(['priv/secret.txt']));
        peerAOverwrite.append('recipients', JSON.stringify(['dev_async_a']));
        peerAOverwrite.append('files', new Blob(['from-a-v2']), 'secret.txt');
        const peerAOverwriteRes = await fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders('dev_async_a'),
          body: peerAOverwrite,
        });
        assert.equal(peerAOverwriteRes.status, 200);
        assert.equal(
          await fs.promises.readFile(
            path.join(UPLOADS_DIR, 'priv/secret.txt'),
            'utf8',
          ),
          'from-a-v2',
        );
      } finally {
        stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      }
    } finally {
      try {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      } catch {}
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('forwards unexpected non-ENOENT fs.promises.access errors to multer callback without unhandled rejections', async () => {
    const { server, baseUrl } = await createServer();
    const origAccess = fs.promises.access;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      fs.promises.access = async function fakeAccess(target, ...args) {
        if (String(target).endsWith('eio-trigger.txt')) {
          const err = new Error('Simulated I/O failure');
          err.code = 'EIO';
          throw err;
        }
        return origAccess.call(this, target, ...args);
      };

      const form = new FormData();
      form.append('files', new Blob(['data']), 'eio-trigger.txt');
      const res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(res.status, 500);
      assert.equal(
        unhandled.length,
        0,
        'Expected no unhandled promise rejections',
      );
    } finally {
      fs.promises.access = origAccess;
      process.off('unhandledRejection', onUnhandled);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function createReceiveShareLink(baseUrl, name) {
    const res = await fetch(`${baseUrl}/api/share-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      },
      body: JSON.stringify({
        mode: 'receive',
        name,
        expiresIn: '1h',
        autoAccept: true,
      }),
    });
    assert.equal(res.status, 201);
    return res.json();
  }

  it('uploads 200 depth-4 nested files via Receive-via-Link with zero sync fs calls, exact manifest ordering, and low event-loop delay', async () => {
    const { server, baseUrl } = await createServer();
    const FILE_COUNT = 200;
    const link = await createReceiveShareLink(baseUrl, 'AsyncBenchDrop');

    const form = new FormData();
    const paths = [];
    for (let i = 0; i < FILE_COUNT; i++) {
      const rel = `share-bench/lvl1_${i % 5}/lvl2_${i % 4}/lvl3_${i % 3}/item_${String(i).padStart(3, '0')}.txt`;
      paths.push(rel);
    }
    form.append('paths', JSON.stringify(paths));
    for (let i = 0; i < FILE_COUNT; i++) {
      form.append(
        'files',
        new Blob([`share-v1:payload:${i}`], { type: 'text/plain' }),
        `item_${String(i).padStart(3, '0')}.txt`,
      );
    }

    const spy = spySyncFsOnUploads();
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();

    try {
      const res = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: form,
        },
      );
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.uploadedCount, FILE_COUNT);
      assert.equal(data.files.length, FILE_COUNT);

      histogram.disable();
      assert.equal(
        spy.calls.length,
        0,
        `Expected 0 sync fs calls on uploads dir, got ${spy.calls.length}: ${JSON.stringify(spy.calls.slice(0, 5))}`,
      );

      // Verify exact manifest ordering: every file's content matches its manifest index
      for (let i = 0; i < FILE_COUNT; i++) {
        assert.equal(data.files[i].name, path.basename(paths[i]));
        const fullPath = path.join(UPLOADS_DIR, link.dropFolder, paths[i]);
        const content = await fs.promises.readFile(fullPath, 'utf8');
        assert.equal(
          content,
          `share-v1:payload:${i}`,
          `Mismatch at index ${i} (${paths[i]})`,
        );
      }

      const p99Ms = histogram.percentile(99) / 1e6;
      assert.ok(
        p99Ms < 250,
        `Expected p99 event-loop delay < 250ms, got ${p99Ms.toFixed(2)}ms`,
      );
    } finally {
      histogram.disable();
      spy.restore();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('preserves Receive-via-Link hidden-dotfile rejection, symlink rejection, and duplicate filename suffixing', async () => {
    const { server, baseUrl } = await createServer();
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-share-outside-'),
    );
    const outsideFile = path.join(outsideDir, 'target.txt');
    fs.writeFileSync(outsideFile, 'outside');

    try {
      const link = await createReceiveShareLink(baseUrl, 'AsyncSecurityDrop');
      const dropDir = path.join(UPLOADS_DIR, link.dropFolder);

      // 1. Hidden dotfile rejection -> 403
      const dotForm = new FormData();
      dotForm.append('paths', JSON.stringify(['safe-folder/.env']));
      dotForm.append('files', new Blob(['SECRET=1']), '.env');
      const dotRes = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: dotForm,
        },
      );
      assert.equal(dotRes.status, 403);

      // 2. Symlink directory rejection -> 403
      fs.mkdirSync(dropDir, { recursive: true });
      const linkDir = path.join(dropDir, 'symlink-dir');
      fs.symlinkSync(outsideDir, linkDir, 'dir');
      const symForm = new FormData();
      symForm.append('paths', JSON.stringify(['symlink-dir/escape.txt']));
      symForm.append('files', new Blob(['escaped']), 'escape.txt');
      const symRes = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: symForm,
        },
      );
      assert.equal(symRes.status, 403);
      assert.equal(fs.existsSync(path.join(outsideDir, 'escape.txt')), false);

      // 3. Duplicate filename suffixing within the same Receive-via-Link drop
      const dupForm1 = new FormData();
      dupForm1.append('paths', JSON.stringify(['nested/dup.txt']));
      dupForm1.append('files', new Blob(['first']), 'dup.txt');
      const dupRes1 = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: dupForm1,
        },
      );
      assert.equal(dupRes1.status, 201);
      const dupData1 = await dupRes1.json();
      assert.equal(dupData1.files[0].name, 'dup.txt');

      const dupForm2 = new FormData();
      dupForm2.append('paths', JSON.stringify(['nested/dup.txt']));
      dupForm2.append('files', new Blob(['second']), 'dup.txt');
      const dupRes2 = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: dupForm2,
        },
      );
      assert.equal(dupRes2.status, 201);
      const dupData2 = await dupRes2.json();
      assert.match(dupData2.files[0].name, /^dup_\d+_[0-9a-f]{4}\.txt$/);
      assert.equal(
        await fs.promises.readFile(
          path.join(dropDir, 'nested', 'dup.txt'),
          'utf8',
        ),
        'first',
      );
      assert.equal(
        await fs.promises.readFile(
          path.join(dropDir, 'nested', dupData2.files[0].name),
          'utf8',
        ),
        'second',
      );
    } finally {
      try {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      } catch {}
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('forwards unexpected fs.promises.mkdir errors in shareDropStorage.destination to multer callback without unhandled rejections', async () => {
    const { server, baseUrl } = await createServer();
    const origMkdir = fs.promises.mkdir;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const link = await createReceiveShareLink(baseUrl, 'AsyncMkdirErrDrop');

      fs.promises.mkdir = async function fakeMkdir(target, ...args) {
        if (String(target).includes('mkdir-eio-trigger')) {
          const err = new Error('Simulated mkdir I/O failure');
          err.code = 'EIO';
          throw err;
        }
        return origMkdir.call(this, target, ...args);
      };

      const form = new FormData();
      form.append('paths', JSON.stringify(['mkdir-eio-trigger/fail.txt']));
      form.append('files', new Blob(['data']), 'fail.txt');
      const res = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(link.token)}/upload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: form,
        },
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /Simulated mkdir I\/O failure/);
      assert.equal(
        unhandled.length,
        0,
        'Expected no unhandled promise rejections',
      );
    } finally {
      fs.promises.mkdir = origMkdir;
      process.off('unhandledRejection', onUnhandled);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
