const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const express = require('express');

const { createFilesRouter } = require('../routes/files');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-active-vault-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createUploadTestHarness({
  activeRoot,
  chunksDir,
  getReqFiles,
  getMetaMap,
  getBody,
  onBroadcast,
}) {
  const uploadCollisionMeta = new WeakMap();
  const broadcastCalls = [];
  const app = express();
  app.use(express.json());

  const stubUpload = {
    array: () => (req, _res, next) => {
      req.files = getReqFiles();
      req.body = getBody ? getBody() : { sender: 'TestPeer' };
      const metaMap = getMetaMap ? getMetaMap() : null;
      if (metaMap) {
        uploadCollisionMeta.set(req, metaMap);
      }
      next();
    },
    single: () => (_req, _res, next) => next(),
  };

  const router = createFilesRouter({
    UPLOADS_DIR: activeRoot,
    getUploadsDir: () => activeRoot,
    uploadCollisionMeta,
    CHUNKS_TEMP_DIR: chunksDir,
    upload: stubUpload,
    chunkUpload: { single: () => (_req, _res, next) => next() },
    broadcastFilesUploaded: (files, sender, senderDeviceId) => {
      if (onBroadcast) onBroadcast();
      broadcastCalls.push({ files, sender, senderDeviceId });
    },
    broadcast: () => {},
    isMac: false,
    isWindows: false,
    stateStore: {
      getState: () => ({ roomSettings: {} }),
      save: () => {},
    },
  });
  app.use('/api', router);

  const server = http.createServer(app);
  return { server, broadcastCalls };
}

function legacyFilterInActiveVault(
  uploadedFiles,
  reqFiles,
  metaMap,
  activeUploadsDir,
) {
  return uploadedFiles.filter((f) => {
    const matchingFile = reqFiles.find((rf) => rf.filename === f.name);
    const fMeta =
      matchingFile && metaMap
        ? metaMap.get(path.resolve(matchingFile.path))
        : null;
    return (
      !fMeta?.uploadsRoot ||
      path.resolve(fMeta.uploadsRoot) === activeUploadsDir
    );
  });
}

describe('POST /api/upload active-vault collection', () => {
  it('broadcasts only the active-vault file when duplicate basenames span non-active and active vaults', async () => {
    const activeRoot = path.join(TEST_ROOT_DIR, 'dup-active');
    const otherRoot = path.join(TEST_ROOT_DIR, 'dup-other');
    const chunksDir = path.join(TEST_ROOT_DIR, 'dup-chunks');
    fs.mkdirSync(path.join(activeRoot, 'b'), { recursive: true });
    fs.mkdirSync(path.join(otherRoot, 'a'), { recursive: true });
    fs.mkdirSync(chunksDir, { recursive: true });

    const otherFilePath = path.join(otherRoot, 'a', 'index.js');
    const activeFilePath = path.join(activeRoot, 'b', 'index.js');
    fs.writeFileSync(otherFilePath, 'console.log("other");');
    fs.writeFileSync(activeFilePath, 'console.log("active");');

    const otherEntry = {
      path: otherFilePath,
      filename: 'index.js',
      originalname: 'index.js',
      size: 21,
      mimetype: 'application/javascript',
    };
    const activeEntry = {
      path: activeFilePath,
      filename: 'index.js',
      originalname: 'index.js',
      size: 22,
      mimetype: 'application/javascript',
    };

    let currentFiles = [];
    let currentMetaMap = null;

    const { server, broadcastCalls } = createUploadTestHarness({
      activeRoot,
      chunksDir,
      getReqFiles: () => currentFiles,
      getMetaMap: () => currentMetaMap,
      getBody: () => ({ sender: 'DupPeer' }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      // Order 1: non-active vault entry appears before active vault entry
      currentFiles = [otherEntry, activeEntry];
      currentMetaMap = new Map([
        [
          path.resolve(otherFilePath),
          { uploadsRoot: otherRoot, policy: 'none' },
        ],
        [
          path.resolve(activeFilePath),
          { uploadsRoot: activeRoot, policy: 'overwrite' },
        ],
      ]);

      const res1 = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res1.status, 200);
      const data1 = await res1.json();
      assert.equal(data1.success, true);
      assert.deepEqual(
        data1.files.map((f) => f.relativePath),
        ['a/index.js', 'b/index.js'],
      );
      assert.equal(broadcastCalls.length, 1);
      assert.deepEqual(
        broadcastCalls[0].files.map((f) => f.relativePath),
        ['b/index.js'],
      );
      assert.equal(broadcastCalls[0].files[0].folder, 'b');
      assert.equal(broadcastCalls[0].files[0].collisionAction, 'overwrite');
      assert.equal(broadcastCalls[0].sender, 'DupPeer');

      // Order 2: active vault entry appears before non-active vault entry
      broadcastCalls.length = 0;
      currentFiles = [activeEntry, otherEntry];

      const res2 = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.success, true);
      assert.deepEqual(
        data2.files.map((f) => f.relativePath),
        ['b/index.js', 'a/index.js'],
      );
      assert.equal(broadcastCalls.length, 1);
      assert.deepEqual(
        broadcastCalls[0].files.map((f) => f.relativePath),
        ['b/index.js'],
      );
      assert.equal(broadcastCalls[0].files[0].folder, 'b');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('defaults to active vault when metaMap or uploadsRoot is omitted and skips broadcast for non-active-only uploads', async () => {
    const activeRoot = path.join(TEST_ROOT_DIR, 'edge-active');
    const otherRoot = path.join(TEST_ROOT_DIR, 'edge-other');
    const chunksDir = path.join(TEST_ROOT_DIR, 'edge-chunks');
    fs.mkdirSync(path.join(activeRoot, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(otherRoot, 'archive'), { recursive: true });
    fs.mkdirSync(chunksDir, { recursive: true });

    const activeFilePath = path.join(activeRoot, 'docs', 'notes.txt');
    const otherFilePath = path.join(otherRoot, 'archive', 'old.txt');
    fs.writeFileSync(activeFilePath, 'active');
    fs.writeFileSync(otherFilePath, 'other');

    let currentFiles = [];
    let currentMetaMap = null;

    const { server, broadcastCalls } = createUploadTestHarness({
      activeRoot,
      chunksDir,
      getReqFiles: () => currentFiles,
      getMetaMap: () => currentMetaMap,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      // Case 1: metaMap is absent -> treated as active vault
      currentFiles = [
        {
          path: activeFilePath,
          filename: 'notes.txt',
          originalname: 'notes.txt',
          size: 6,
          mimetype: 'text/plain',
        },
      ];
      currentMetaMap = null;

      const res1 = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res1.status, 200);
      assert.equal(broadcastCalls.length, 1);
      assert.deepEqual(
        broadcastCalls[0].files.map((f) => f.relativePath),
        ['docs/notes.txt'],
      );

      // Case 2: fileMeta exists without uploadsRoot -> treated as active vault
      broadcastCalls.length = 0;
      currentMetaMap = new Map([
        [path.resolve(activeFilePath), { suffixed: true }],
      ]);

      const res2 = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res2.status, 200);
      assert.equal(broadcastCalls.length, 1);
      assert.equal(broadcastCalls[0].files[0].collisionAction, 'auto_suffix');

      // Case 3: only non-active vault files -> response includes them, broadcast is not called
      broadcastCalls.length = 0;
      currentFiles = [
        {
          path: otherFilePath,
          filename: 'old.txt',
          originalname: 'old.txt',
          size: 5,
          mimetype: 'text/plain',
        },
      ];
      currentMetaMap = new Map([
        [path.resolve(otherFilePath), { uploadsRoot: otherRoot }],
      ]);

      const res3 = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res3.status, 200);
      const data3 = await res3.json();
      assert.deepEqual(
        data3.files.map((f) => f.relativePath),
        ['archive/old.txt'],
      );
      assert.equal(broadcastCalls.length, 0);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('scales linearly on a multi-thousand-file batch without scanning req.files', async () => {
    const fileCount = 5000;
    const activeRoot = path.join(TEST_ROOT_DIR, 'scale-active');
    const otherRoot = path.join(TEST_ROOT_DIR, 'scale-other');
    const chunksDir = path.join(TEST_ROOT_DIR, 'scale-chunks');
    const activeBatchDir = path.join(activeRoot, 'batch');
    const otherBatchDir = path.join(otherRoot, 'batch');
    fs.mkdirSync(activeBatchDir, { recursive: true });
    fs.mkdirSync(otherBatchDir, { recursive: true });
    fs.mkdirSync(chunksDir, { recursive: true });

    const reqFiles = [];
    const metaMap = new Map();
    const resolvedActiveRoot = path.resolve(activeRoot);

    for (let i = 0; i < fileCount; i++) {
      const isActive = i % 2 === 0;
      const filename = `item_${i}.txt`;
      const fullPath = path.join(
        isActive ? activeBatchDir : otherBatchDir,
        filename,
      );
      fs.writeFileSync(fullPath, '');
      reqFiles.push({
        path: fullPath,
        filename,
        originalname: filename,
        size: 0,
        mimetype: 'text/plain',
      });
      metaMap.set(path.resolve(fullPath), {
        uploadsRoot: isActive ? activeRoot : otherRoot,
      });
    }

    let findCalls = 0;
    const origFind = Array.prototype.find;
    reqFiles.find = function (...args) {
      findCalls += 1;
      return origFind.apply(this, args);
    };

    let resolvedPathMetaLookups = 0;
    const origMetaGet = metaMap.get.bind(metaMap);
    metaMap.get = (key) => {
      if (typeof key === 'string' && path.isAbsolute(key)) {
        resolvedPathMetaLookups += 1;
      }
      return origMetaGet(key);
    };

    let lastLstatCompletedAt = 0;
    const origLstat = fs.promises.lstat;
    fs.promises.lstat = async function (...args) {
      const result = await origLstat.apply(this, args);
      lastLstatCompletedAt = performance.now();
      return result;
    };

    let broadcastCalledAt = 0;
    const { server, broadcastCalls } = createUploadTestHarness({
      activeRoot,
      chunksDir,
      getReqFiles: () => reqFiles,
      getMetaMap: () => metaMap,
      onBroadcast: () => {
        broadcastCalledAt = performance.now();
      },
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      const postFixCompletionMs = Math.max(
        0,
        broadcastCalledAt - lastLstatCompletedAt,
      );

      assert.equal(data.files.length, fileCount);
      assert.equal(broadcastCalls.length, 1);
      assert.equal(broadcastCalls[0].files.length, fileCount / 2);
      assert.equal(
        findCalls,
        0,
        'POST /api/upload must not scan req.files with Array.prototype.find',
      );
      assert.equal(
        resolvedPathMetaLookups,
        fileCount,
        'POST /api/upload must look up each resolved file path in metaMap only once',
      );

      // Compare against the legacy quadratic filter on the same 5,000-file batch
      const legacyStart = performance.now();
      const legacyResult = legacyFilterInActiveVault(
        data.files,
        reqFiles,
        metaMap,
        resolvedActiveRoot,
      );
      const legacyMs = performance.now() - legacyStart;

      assert.equal(legacyResult.length, fileCount / 2);
      assert.equal(findCalls, fileCount);
      assert.ok(
        postFixCompletionMs < legacyMs / 4,
        `Expected post-canonicalization completion (${postFixCompletionMs.toFixed(1)} ms) to be >4x faster than legacy quadratic filter (${legacyMs.toFixed(1)} ms)`,
      );
    } finally {
      fs.promises.lstat = origLstat;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
