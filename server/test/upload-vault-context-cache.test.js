const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-vault-ctx-cache-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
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

function createMetadataSpy(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const rootPrefix = resolvedRoot + path.sep;
  const counts = {
    lstat: 0,
    stat: 0,
    access: 0,
    mkdir: 0,
    realpath: 0,
    realpathRootCalls: 0,
    mkdirTargets: new Map(),
  };

  const isUnderRoot = (target) => {
    if (typeof target !== 'string' && !Buffer.isBuffer(target)) return false;
    const resolved = path.resolve(String(target));
    return resolved === resolvedRoot || resolved.startsWith(rootPrefix);
  };

  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  const origAccess = fs.promises.access;
  const origMkdir = fs.promises.mkdir;
  const origRealpathPromises = fs.promises.realpath;
  const origRealpathNative = fs.realpath && fs.realpath.native;

  const trackRealpath = (target) => {
    if (!isUnderRoot(target)) return;
    counts.realpath++;
    if (path.resolve(String(target)) === resolvedRoot) {
      counts.realpathRootCalls++;
    }
  };

  fs.promises.lstat = function spyLstat(target, ...args) {
    if (isUnderRoot(target)) counts.lstat++;
    return origLstat.call(this, target, ...args);
  };
  fs.promises.stat = function spyStat(target, ...args) {
    if (isUnderRoot(target)) counts.stat++;
    return origStat.call(this, target, ...args);
  };
  fs.promises.access = function spyAccess(target, ...args) {
    if (isUnderRoot(target)) counts.access++;
    return origAccess.call(this, target, ...args);
  };
  fs.promises.mkdir = function spyMkdir(target, ...args) {
    const resolved = path.resolve(String(target));
    if (isUnderRoot(target)) {
      counts.mkdir++;
    }
    counts.mkdirTargets.set(
      resolved,
      (counts.mkdirTargets.get(resolved) || 0) + 1,
    );
    return origMkdir.call(this, target, ...args);
  };
  fs.promises.realpath = function spyRealpath(target, ...args) {
    trackRealpath(target);
    return origRealpathPromises.call(this, target, ...args);
  };
  if (typeof origRealpathNative === 'function') {
    fs.realpath.native = function spyRealpathNative(target, ...args) {
      trackRealpath(target);
      return origRealpathNative.call(this, target, ...args);
    };
  }

  return {
    counts,
    totalMetadataSyscalls() {
      return (
        counts.lstat +
        counts.stat +
        counts.access +
        counts.mkdir +
        counts.realpath
      );
    },
    reset() {
      counts.lstat = 0;
      counts.stat = 0;
      counts.access = 0;
      counts.mkdir = 0;
      counts.realpath = 0;
      counts.realpathRootCalls = 0;
      counts.mkdirTargets.clear();
    },
    restore() {
      fs.promises.lstat = origLstat;
      fs.promises.stat = origStat;
      fs.promises.access = origAccess;
      fs.promises.mkdir = origMkdir;
      fs.promises.realpath = origRealpathPromises;
      if (typeof origRealpathNative === 'function') {
        fs.realpath.native = origRealpathNative;
      }
    },
  };
}

describe('Request-scoped upload vault context cache', () => {
  it('shares verifiedDirs and realRoot across upload phases, deduplicates mkdir, removes post-upload stat, and seeds SHA-256 cache for 200 nested files', async () => {
    const { server, baseUrl } = await createServer();
    const FILE_COUNT = 200;
    const SUBDIR_COUNT = 20;
    const payloadBuf = Buffer.alloc(1024, 0x61);

    const buildNestedForm = (tag) => {
      const form = new FormData();
      const paths = [];
      for (let i = 0; i < FILE_COUNT; i++) {
        const d = i % SUBDIR_COUNT;
        const rel = `vault-bench/lvl1/lvl2/sub_${String(d).padStart(2, '0')}/file_${String(i).padStart(3, '0')}.bin`;
        paths.push(rel);
      }
      form.append('paths', JSON.stringify(paths));
      for (let i = 0; i < FILE_COUNT; i++) {
        const body = Buffer.concat([Buffer.from(`${tag}:${i}:`), payloadBuf]);
        form.append(
          'files',
          new Blob([body], { type: 'application/octet-stream' }),
          `file_${String(i).padStart(3, '0')}.bin`,
        );
      }
      return { form, paths };
    };

    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
    stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
    const spy = createMetadataSpy(UPLOADS_DIR);

    try {
      // Pass 1: Fresh 200 nested 1 KiB files across 20 leaf subdirectories
      const first = buildNestedForm('fresh');
      const res1 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: first.form,
      });
      assert.equal(res1.status, 200);
      const data1 = await res1.json();
      assert.equal(data1.success, true);
      assert.equal(data1.files.length, FILE_COUNT);

      assert.equal(
        spy.counts.mkdir,
        SUBDIR_COUNT,
        `Expected mkdir once per unique directory (${SUBDIR_COUNT}), got ${spy.counts.mkdir}`,
      );
      assert.equal(
        spy.counts.realpathRootCalls,
        1,
        `Expected realpath on uploadsRoot once, got ${spy.counts.realpathRootCalls}`,
      );
      assert.equal(
        spy.counts.stat,
        0,
        `Expected 0 post-upload fs.promises.stat calls, got ${spy.counts.stat}`,
      );
      assert.equal(
        spy.counts.access,
        FILE_COUNT,
        `Expected 1 fs.promises.access per file (${FILE_COUNT}), got ${spy.counts.access}`,
      );
      const freshTotal = spy.totalMetadataSyscalls();
      assert.ok(
        freshTotal <= 821,
        `Expected <= 821 total metadata syscalls for 200 fresh nested files, got ${freshTotal} (${JSON.stringify(spy.counts)})`,
      );

      // Verify SHA-256 cache was seeded from canonical.stat (HEAD never hashes on demand, so X-Content-SHA256 proves a cache hit)
      const sampleRel = first.paths[0];
      const expectedFirstDigest = crypto
        .createHash('sha256')
        .update(Buffer.concat([Buffer.from('fresh:0:'), payloadBuf]))
        .digest('hex');
      const headRes1 = await fetch(
        `${baseUrl}/api/files/${sampleRel.split('/').map(encodeURIComponent).join('/')}`,
        { method: 'HEAD' },
      );
      assert.equal(headRes1.status, 200);
      assert.equal(
        headRes1.headers.get('x-content-sha256'),
        expectedFirstDigest,
        'Expected HEAD /api/files to return seeded X-Content-SHA256 from cache',
      );

      // Pass 2: Overwrite all 200 existing nested files
      spy.reset();
      const second = buildNestedForm('overwrite');
      const res2 = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: second.form,
      });
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.success, true);
      assert.equal(data2.files.length, FILE_COUNT);

      assert.equal(
        spy.counts.mkdir,
        SUBDIR_COUNT,
        `Expected mkdir once per unique directory (${SUBDIR_COUNT}) on overwrite, got ${spy.counts.mkdir}`,
      );
      assert.equal(
        spy.counts.realpathRootCalls,
        1,
        `Expected realpath on uploadsRoot once across filename + POST /api/upload, got ${spy.counts.realpathRootCalls}`,
      );
      assert.equal(
        spy.counts.stat,
        0,
        `Expected 0 post-upload fs.promises.stat calls on overwrite, got ${spy.counts.stat}`,
      );
      assert.equal(
        spy.counts.access,
        FILE_COUNT,
        `Expected 1 fs.promises.access per file (${FILE_COUNT}) on overwrite, got ${spy.counts.access}`,
      );
      const overwriteTotal = spy.totalMetadataSyscalls();
      assert.ok(
        overwriteTotal <= 1282,
        `Expected <= 1282 total metadata syscalls for 200 overwrite nested files, got ${overwriteTotal} (${JSON.stringify(spy.counts)})`,
      );

      // Verify SHA-256 cache was updated with the overwritten digest
      const expectedOverwriteDigest = crypto
        .createHash('sha256')
        .update(Buffer.concat([Buffer.from('overwrite:0:'), payloadBuf]))
        .digest('hex');
      const headRes2 = await fetch(
        `${baseUrl}/api/files/${sampleRel.split('/').map(encodeURIComponent).join('/')}`,
        { method: 'HEAD' },
      );
      assert.equal(headRes2.status, 200);
      assert.equal(
        headRes2.headers.get('x-content-sha256'),
        expectedOverwriteDigest,
        'Expected HEAD /api/files to return updated X-Content-SHA256 after overwrite',
      );
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      spy.restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces auto_suffix, skip, and overwrite (including isClientPermittedForFile) for duplicate paths within the same multipart request', async () => {
    const { server, baseUrl } = await createServer();
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;

    try {
      // 1. auto_suffix: two parts with identical relative path in one request
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const suffixForm = new FormData();
      suffixForm.append(
        'paths',
        JSON.stringify(['same-req-suffix/dup.txt', 'same-req-suffix/dup.txt']),
      );
      suffixForm.append('files', new Blob(['part-one']), 'dup.txt');
      suffixForm.append('files', new Blob(['part-two']), 'dup.txt');
      const suffixRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: suffixForm,
      });
      assert.equal(suffixRes.status, 200);
      const suffixData = await suffixRes.json();
      assert.equal(suffixData.files.length, 2);
      assert.deepEqual(
        suffixData.files.map((f) => f.relativePath),
        ['same-req-suffix/dup.txt', 'same-req-suffix/dup (2).txt'],
      );
      assert.equal(
        await fs.promises.readFile(
          path.join(UPLOADS_DIR, 'same-req-suffix/dup.txt'),
          'utf8',
        ),
        'part-one',
      );
      assert.equal(
        await fs.promises.readFile(
          path.join(UPLOADS_DIR, 'same-req-suffix/dup (2).txt'),
          'utf8',
        ),
        'part-two',
      );

      // 2. skip: duplicate paths within one request skip the second part and deduplicate CHUNKS_TEMP_DIR mkdir
      stateStore.getState().roomSettings.collisionPolicy = 'skip';
      const skipForm = new FormData();
      skipForm.append(
        'paths',
        JSON.stringify([
          'same-req-skip/a.txt',
          'same-req-skip/a.txt',
          'same-req-skip/a.txt',
        ]),
      );
      skipForm.append('files', new Blob(['first-keep']), 'a.txt');
      skipForm.append('files', new Blob(['second-skip']), 'a.txt');
      skipForm.append('files', new Blob(['third-skip']), 'a.txt');
      const skipRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: skipForm,
      });
      assert.equal(skipRes.status, 200);
      const skipData = await skipRes.json();
      assert.equal(skipData.files.length, 1);
      assert.equal(skipData.skippedFiles.length, 2);
      assert.equal(
        await fs.promises.readFile(
          path.join(UPLOADS_DIR, 'same-req-skip/a.txt'),
          'utf8',
        ),
        'first-keep',
      );

      // 3. overwrite: untargeted duplicate succeeds; targeted file owned by Peer A blocks Peer B with 403
      stateStore.getState().roomSettings.collisionPolicy = 'overwrite';
      const seedTargetForm = new FormData();
      seedTargetForm.append('paths', JSON.stringify(['same-req-ovr/priv.txt']));
      seedTargetForm.append('recipients', JSON.stringify(['peer_owner']));
      seedTargetForm.append('files', new Blob(['owner-secret']), 'priv.txt');
      const seedRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('peer_owner'),
        body: seedTargetForm,
      });
      assert.equal(seedRes.status, 200);

      const unauthorizedForm = new FormData();
      unauthorizedForm.append(
        'paths',
        JSON.stringify(['same-req-ovr/priv.txt', 'same-req-ovr/priv.txt']),
      );
      unauthorizedForm.append('files', new Blob(['intruder-1']), 'priv.txt');
      unauthorizedForm.append('files', new Blob(['intruder-2']), 'priv.txt');
      const unauthorizedRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders('peer_intruder'),
        body: unauthorizedForm,
      });
      assert.equal(unauthorizedRes.status, 403);
      assert.equal(
        await fs.promises.readFile(
          path.join(UPLOADS_DIR, 'same-req-ovr/priv.txt'),
          'utf8',
        ),
        'owner-secret',
      );
    } finally {
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps verifiedDirs strictly request-scoped so symlink swaps between requests and hidden segments return 403', async () => {
    const { server, baseUrl } = await createServer();
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-vault-ctx-outside-'),
    );

    try {
      // Request 1 succeeds and populates verifiedDirs for request 1
      const req1Form = new FormData();
      req1Form.append('paths', JSON.stringify(['swap-dir/ok.txt']));
      req1Form.append('files', new Blob(['ok']), 'ok.txt');
      const req1Res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: req1Form,
      });
      assert.equal(req1Res.status, 200);

      // Swap swap-dir with a symlink to outsideDir before Request 2
      const swapDir = path.join(UPLOADS_DIR, 'swap-dir');
      fs.rmSync(swapDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, swapDir, 'dir');

      const req2Form = new FormData();
      req2Form.append('paths', JSON.stringify(['swap-dir/escape.txt']));
      req2Form.append('files', new Blob(['nope']), 'escape.txt');
      const req2Res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: req2Form,
      });
      assert.equal(req2Res.status, 403);
      assert.equal(fs.existsSync(path.join(outsideDir, 'escape.txt')), false);

      // Hidden path segment still rejected with 403
      const hiddenForm = new FormData();
      hiddenForm.append('paths', JSON.stringify(['safe/.hidden/secret.txt']));
      hiddenForm.append('files', new Blob(['secret']), 'secret.txt');
      const hiddenRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: hiddenForm,
      });
      assert.equal(hiddenRes.status, 403);
    } finally {
      try {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      } catch {}
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
