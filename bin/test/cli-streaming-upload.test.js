'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-stream-test-'),
);

process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');

const {
  DEFAULT_FS_CONCURRENCY,
  DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
  walkUploadItems,
  uploadSmallBatch,
  uploadPathsStreaming,
} = require('../lib/upload');
const { createProgressReporter } = require('../lib/progress');
const { runCli } = require('../airbridge');

after(() => {
  fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
});

function createCaptureStream(options = {}) {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString('utf8');
      cb();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  if (options.columns) stream.columns = options.columns;
  stream.getText = () => text;
  return stream;
}

function makeMockUploadResponse(form) {
  const pathsJson = form.get('paths');
  const paths = pathsJson ? JSON.parse(pathsJson) : [];
  const files = form.getAll('files');
  return new Response(
    JSON.stringify({
      success: true,
      files: paths.map((relativePath, idx) => ({
        name: files[idx] ? files[idx].name : path.posix.basename(relativePath),
        relativePath,
        size: files[idx] ? files[idx].size : 0,
      })),
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

describe('Streaming directory walker and small-file batch upload pipeline', () => {
  it('starts the first POST /api/upload before a 5,000-file directory walk finishes and uploads every file exactly once', async () => {
    const treeRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'tree-5k-'));
    const folderPath = path.join(treeRoot, 'dataset');
    const dirCount = 50;
    const filesPerDir = 100; // 5,000 regular files total
    const expectedPaths = new Set();

    for (let d = 0; d < dirCount; d += 1) {
      const subName = `dir-${String(d).padStart(2, '0')}`;
      const subPath = path.join(folderPath, subName);
      fs.mkdirSync(subPath, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        const fileName = `file-${String(f).padStart(3, '0')}.txt`;
        fs.writeFileSync(
          path.join(subPath, fileName),
          `${subName}/${fileName}`,
        );
        expectedPaths.add(`dataset/${subName}/${fileName}`);
      }
      if (d < 5) {
        fs.writeFileSync(path.join(subPath, '.hidden'), 'skip');
        fs.writeFileSync(path.join(subPath, 'ignore.tmp'), 'excluded');
      }
    }

    const originalReaddir = fs.promises.readdir;
    let readdirCallsCompleted = 0;
    const totalExpectedDirs = 1 + dirCount; // root + 50 subdirs
    let firstUploadReaddirCount = null;
    let activeUploads = 0;
    let maxActiveUploads = 0;
    let uploadBatchCount = 0;
    const uploadedPaths = [];
    const alignedErrors = [];

    fs.promises.readdir = async (...args) => {
      const res = await originalReaddir.apply(fs.promises, args);
      readdirCallsCompleted += 1;
      return res;
    };

    try {
      const result = await uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:5050',
        inputPaths: [folderPath],
        cwd: treeRoot,
        excludePatterns: ['*.tmp'],
        smallBatchMaxFiles: 64,
        maxInflightSmallBatches: 2,
        fetchImpl: async (url, init) => {
          assert.equal(String(url), 'http://127.0.0.1:5050/api/upload');
          if (firstUploadReaddirCount === null) {
            firstUploadReaddirCount = readdirCallsCompleted;
          }
          uploadBatchCount += 1;
          activeUploads += 1;
          if (activeUploads > maxActiveUploads) {
            maxActiveUploads = activeUploads;
          }

          const paths = JSON.parse(init.body.get('paths'));
          const files = init.body.getAll('files');
          if (paths.length !== files.length) {
            alignedErrors.push(
              `Length mismatch: paths=${paths.length}, files=${files.length}`,
            );
          } else {
            for (let i = 0; i < paths.length; i += 1) {
              if (path.posix.basename(paths[i]) !== files[i].name) {
                alignedErrors.push(
                  `Name mismatch at ${i}: ${paths[i]} vs ${files[i].name}`,
                );
              }
              uploadedPaths.push(paths[i]);
            }
          }

          await new Promise((resolve) => setTimeout(resolve, 2));
          activeUploads -= 1;
          return makeMockUploadResponse(init.body);
        },
      });

      assert.equal(alignedErrors.length, 0, alignedErrors.join('; '));
      assert.ok(
        firstUploadReaddirCount !== null &&
          firstUploadReaddirCount < totalExpectedDirs,
        `Expected first POST /api/upload before all ${totalExpectedDirs} directories were walked, got ${firstUploadReaddirCount}`,
      );
      assert.ok(
        uploadBatchCount >= Math.ceil(5000 / 64),
        `Expected multiple batches, got ${uploadBatchCount}`,
      );
      assert.ok(
        maxActiveUploads <= DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
        `Expected <= ${DEFAULT_MAX_INFLIGHT_SMALL_BATCHES} active HTTP batches, got ${maxActiveUploads}`,
      );
      assert.equal(uploadedPaths.length, 5000);
      assert.equal(new Set(uploadedPaths).size, 5000);
      for (const rel of expectedPaths) {
        assert.ok(uploadedPaths.includes(rel), `Missing uploaded file: ${rel}`);
      }
      assert.equal(result.files.length, 5000);
      assert.equal(result.skippedHidden.length, 5);
      assert.equal(result.excludedCount, 5);
    } finally {
      fs.promises.readdir = originalReaddir;
    }
  });

  it('splits small batches by file count and byte cap and keeps FormData files aligned with paths', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'batch-split-'));
    const folder = path.join(dir, 'bundle');
    fs.mkdirSync(folder, { recursive: true });

    const payloadSizes = [400, 400, 400, 700, 1200, 200];
    for (let i = 0; i < payloadSizes.length; i += 1) {
      const name = `item-${i}.bin`;
      fs.writeFileSync(
        path.join(folder, name),
        Buffer.alloc(payloadSizes[i], 0x41 + i),
      );
    }

    const seenBatches = [];
    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      smallBatchMaxFiles: 10,
      smallBatchMaxBytes: 1000,
      maxInflightSmallBatches: 1,
      fetchImpl: async (_url, init) => {
        const paths = JSON.parse(init.body.get('paths'));
        const files = init.body.getAll('files');
        assert.equal(paths.length, files.length);
        const contents = [];
        for (let i = 0; i < paths.length; i += 1) {
          assert.equal(path.posix.basename(paths[i]), files[i].name);
          const buf = Buffer.from(await files[i].arrayBuffer());
          contents.push({ path: paths[i], size: buf.length, byte0: buf[0] });
        }
        seenBatches.push(contents);
        return makeMockUploadResponse(init.body);
      },
    });

    assert.equal(res.files.length, payloadSizes.length);
    assert.ok(
      seenBatches.length >= 4,
      `Expected byte-capped splitting into >= 4 batches, got ${seenBatches.length}`,
    );
    for (const batch of seenBatches) {
      const batchBytes = batch.reduce((sum, f) => sum + f.size, 0);
      if (batch.length > 1) {
        assert.ok(
          batchBytes <= 1000,
          `Multi-file batch exceeded byte cap: ${batchBytes}`,
        );
      }
      for (const f of batch) {
        const idx = Number(f.path.match(/item-(\d+)\.bin/)[1]);
        assert.equal(f.size, payloadSizes[idx]);
        assert.equal(f.byte0, 0x41 + idx);
      }
    }
  });

  it('opens blobs in uploadSmallBatch with bounded concurrency and preserves FormData alignment', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'blob-conc-'));
    const items = [];
    for (let i = 0; i < 40; i += 1) {
      const filename = `f-${String(i).padStart(2, '0')}.txt`;
      const fullPath = path.join(dir, filename);
      fs.writeFileSync(fullPath, `payload-${i}`);
      items.push({
        fullPath,
        relativePath: `batch/${filename}`,
        filename,
        size: Buffer.byteLength(`payload-${i}`),
      });
    }

    const originalOpenAsBlob = fs.openAsBlob;
    let activeOpens = 0;
    let maxActiveOpens = 0;
    fs.openAsBlob = async (filePath) => {
      activeOpens += 1;
      if (activeOpens > maxActiveOpens) maxActiveOpens = activeOpens;
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await originalOpenAsBlob.call(fs, filePath);
      } finally {
        activeOpens -= 1;
      }
    };

    try {
      let receivedPaths = null;
      let receivedTexts = null;
      await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items,
        fsConcurrency: DEFAULT_FS_CONCURRENCY,
        fetchImpl: async (_url, init) => {
          receivedPaths = JSON.parse(init.body.get('paths'));
          const files = init.body.getAll('files');
          receivedTexts = await Promise.all(files.map((blob) => blob.text()));
          return makeMockUploadResponse(init.body);
        },
      });

      assert.ok(
        maxActiveOpens <= DEFAULT_FS_CONCURRENCY,
        `Expected <= ${DEFAULT_FS_CONCURRENCY} concurrent openAsBlob calls, got ${maxActiveOpens}`,
      );
      assert.ok(
        maxActiveOpens > 1,
        `Expected concurrent openAsBlob calls, got max ${maxActiveOpens}`,
      );
      assert.equal(receivedPaths.length, 40);
      for (let i = 0; i < 40; i += 1) {
        assert.equal(
          receivedPaths[i],
          `batch/f-${String(i).padStart(2, '0')}.txt`,
        );
        assert.equal(receivedTexts[i], `payload-${i}`);
      }
    } finally {
      fs.openAsBlob = originalOpenAsBlob;
    }
  });

  it('applies backpressure so a stalled HTTP upload pauses directory walking', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'backpressure-'));
    const folder = path.join(dir, 'many');
    fs.mkdirSync(folder, { recursive: true });
    const totalFiles = 160;
    for (let i = 0; i < totalFiles; i += 1) {
      fs.writeFileSync(
        path.join(folder, `file-${String(i).padStart(3, '0')}.txt`),
        `data-${i}`,
      );
    }

    const originalStat = fs.promises.stat;
    let statCalls = 0;
    fs.promises.stat = async (...args) => {
      statCalls += 1;
      return originalStat.apply(fs.promises, args);
    };

    let releaseFirstBatch;
    const firstBatchStarted = new Promise((resolve) => {
      releaseFirstBatch = resolve;
    });
    let unblockUpload;
    const uploadGate = new Promise((resolve) => {
      unblockUpload = resolve;
    });

    let batchIndex = 0;
    try {
      const uploadPromise = uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:5050',
        inputPaths: [folder],
        cwd: dir,
        fsConcurrency: 4,
        smallBatchMaxFiles: 4,
        maxInflightSmallBatches: 1,
        highWaterMark: 8,
        fetchImpl: async (_url, init) => {
          batchIndex += 1;
          if (batchIndex === 1) {
            releaseFirstBatch();
            await uploadGate;
          }
          return makeMockUploadResponse(init.body);
        },
      });

      await firstBatchStarted;
      // Allow any in-flight tasks up to highWaterMark to settle while HTTP is blocked
      await new Promise((resolve) => setTimeout(resolve, 60));
      const statCallsWhileBlocked = statCalls;

      // With maxInflight=1, batchMaxFiles=4, highWaterMark=8, fsConcurrency=4,
      // the walker must pause well before stating all 160 files.
      assert.ok(
        statCallsWhileBlocked < 40,
        `Expected backpressure to pause walker below 40 stat calls, got ${statCallsWhileBlocked}`,
      );

      unblockUpload();
      const res = await uploadPromise;
      assert.equal(res.files.length, totalFiles);
    } finally {
      fs.promises.stat = originalStat;
    }
  });

  it('halts directory walking and in-flight HTTP requests on AbortSignal without unhandled rejections', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abort-walk-'));
    const folder = path.join(dir, 'abortable');
    for (let d = 0; d < 15; d += 1) {
      const sub = path.join(folder, `d-${String(d).padStart(2, '0')}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 20; f += 1) {
        fs.writeFileSync(path.join(sub, `f-${f}.txt`), 'hello');
      }
    }

    const unhandled = [];
    const onUnhandled = (reason) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const abortController = new AbortController();
    let fetchAborted = false;
    let fetchCount = 0;

    try {
      await assert.rejects(
        () =>
          uploadPathsStreaming({
            baseUrl: 'http://127.0.0.1:5050',
            inputPaths: [folder],
            cwd: dir,
            smallBatchMaxFiles: 4,
            maxInflightSmallBatches: 2,
            highWaterMark: 8,
            signal: abortController.signal,
            fetchImpl: async (_url, init) => {
              fetchCount += 1;
              return new Promise((_resolve, reject) => {
                const abortNow = () => {
                  fetchAborted = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  abortNow();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', abortNow, {
                    once: true,
                  });
                }
                if (fetchCount === 1) {
                  setTimeout(() => abortController.abort(), 5);
                }
              });
            },
          }),
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );

      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(fetchAborted, true);
      assert.equal(
        unhandled.length,
        0,
        `Unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`,
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('routes files >= parallelThresholdBytes to uploadFileParallel and falls back to uploadSmallBatch on 404/405/501', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mixed-large-'));
    const folder = path.join(dir, 'mixed');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'small-a.txt'), 'small-a');
    fs.writeFileSync(
      path.join(folder, 'large-b.bin'),
      Buffer.alloc(4096, 0x7a),
    );
    fs.writeFileSync(
      path.join(folder, 'large-c.bin'),
      Buffer.alloc(4096, 0x79),
    );

    const parallelHits = [];
    const smallBatchPaths = [];
    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      parallelThresholdBytes: 2048,
      chunkSizeBytes: 1024,
      smallBatchMaxFiles: 2,
      maxInflightSmallBatches: 1,
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel')) {
          parallelHits.push(init.body.get('relativePath'));
          return new Response(JSON.stringify({ error: 'Not implemented' }), {
            status: 501,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/api/upload')) {
          smallBatchPaths.push(...JSON.parse(init.body.get('paths')));
          return makeMockUploadResponse(init.body);
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      },
    });

    assert.equal(parallelHits.length, 1);
    assert.equal(res.files.length, 3);
    assert.deepEqual(smallBatchPaths.slice().sort(), [
      'mixed/large-b.bin',
      'mixed/large-c.bin',
      'mixed/small-a.txt',
    ]);
  });

  it('starts progress with null totals during streaming discovery and updates totals when discovery completes', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'progress-stream-'));
    const folder = path.join(dir, 'docs');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(folder, `doc-${i}.txt`), '1234567890');
    }

    const startCalls = [];
    const updateCalls = [];
    const stderr = createCaptureStream({ isTTY: true, columns: 120 });
    const baseProgress = createProgressReporter({
      stderr,
      isTTY: true,
      throttleMs: 0,
    });
    const spyProgress = {
      ...baseProgress,
      start(opts) {
        startCalls.push({ ...opts });
        return baseProgress.start(opts);
      },
      update(patch, force) {
        updateCalls.push({ ...patch });
        return baseProgress.update(patch, force);
      },
    };

    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      smallBatchMaxFiles: 2,
      progress: spyProgress,
      fetchImpl: async (_url, init) => makeMockUploadResponse(init.body),
    });

    assert.equal(res.files.length, 6);
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].totalBytes, null);
    assert.equal(startCalls[0].totalFiles, null);
    assert.ok(
      updateCalls.some((u) => u.totalBytes === 60 && u.totalFiles === 6),
      'Expected progress.update to receive discovered totalBytes and totalFiles',
    );
  });

  it('streams folder uploads end-to-end via runCli against a live AirBridge server across multiple POST /api/upload batches', async () => {
    const { server } = require('../../server/index');
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-stream-'));
      const folder = path.join(workDir, 'project');
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(folder, '.DS_Store'), 'hidden');
      for (let i = 0; i < 12; i += 1) {
        const target =
          i % 2 === 0
            ? path.join(folder, `root-${i}.txt`)
            : path.join(folder, 'sub', `nested-${i}.txt`);
        fs.writeFileSync(target, `content-${i}`);
      }

      let uploadRequests = 0;
      const stdout = createCaptureStream();
      const stderr = createCaptureStream({ isTTY: true, columns: 120 });
      const code = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--json', folder],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
          smallBatchMaxFiles: 4,
          maxInflightSmallBatches: 2,
          fetchImpl: async (url, init) => {
            if (String(url).endsWith('/api/upload')) {
              uploadRequests += 1;
            }
            return fetch(url, init);
          },
        },
      );

      assert.equal(code, 0, stderr.getText());
      assert.equal(uploadRequests, 3); // 12 files / 4 per batch
      const payload = JSON.parse(stdout.getText());
      assert.equal(payload.files.length, 12);
      assert.deepEqual(payload.skippedHidden, ['project/.DS_Store']);

      for (let i = 0; i < 12; i += 1) {
        const diskPath =
          i % 2 === 0
            ? path.join(uploadsDir, 'project', `root-${i}.txt`)
            : path.join(uploadsDir, 'project', 'sub', `nested-${i}.txt`);
        assert.equal(fs.readFileSync(diskPath, 'utf8'), `content-${i}`);
      }
    } finally {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('walkUploadItems supports early break without leaving dangling promises or unhandled rejections', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'early-break-'));
    const folder = path.join(dir, 'items');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(path.join(folder, `f-${i}.txt`), 'x');
    }

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const seen = [];
      for await (const item of walkUploadItems([folder], dir, {
        highWaterMark: 4,
      })) {
        seen.push(item.relativePath);
        if (seen.length === 3) break;
      }
      assert.equal(seen.length, 3);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('applies nested .gitignore rules with negation alongside explicit --exclude while keeping .gitignore in skippedHidden', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'gitignore-walk-'));
    const project = path.join(dir, 'repo');
    fs.mkdirSync(path.join(project, 'build'), { recursive: true });
    fs.mkdirSync(path.join(project, 'src', 'build'), { recursive: true });
    fs.mkdirSync(path.join(project, 'src', 'nested'), { recursive: true });

    // Root .gitignore: comments, dir-only, leading-slash anchor, wildcard + negation
    fs.writeFileSync(
      path.join(project, '.gitignore'),
      [
        '# Ignore logs except important.log',
        '*.log',
        '!important.log',
        '/root-only.txt',
        'build/',
        '',
      ].join('\n'),
    );
    // Nested .gitignore overrides root *.log inside src/nested
    fs.writeFileSync(
      path.join(project, 'src', 'nested', '.gitignore'),
      ['!debug.log', 'secret.txt'].join('\n'),
    );

    fs.writeFileSync(path.join(project, 'keep.txt'), 'ok');
    fs.writeFileSync(path.join(project, 'drop.log'), 'ignored');
    fs.writeFileSync(path.join(project, 'important.log'), 're-included');
    fs.writeFileSync(path.join(project, 'root-only.txt'), 'anchored ignored');
    fs.writeFileSync(path.join(project, 'manual.tmp'), 'excluded by --exclude');
    fs.writeFileSync(path.join(project, 'build', 'out.js'), 'dir ignored');
    fs.writeFileSync(
      path.join(project, 'src', 'root-only.txt'),
      'not anchored here',
    );
    fs.writeFileSync(
      path.join(project, 'src', 'build', 'out.js'),
      'dir ignored anywhere',
    );
    fs.writeFileSync(
      path.join(project, 'src', 'nested', 'debug.log'),
      'negated in nested',
    );
    fs.writeFileSync(
      path.join(project, 'src', 'nested', 'other.log'),
      'still ignored',
    );
    fs.writeFileSync(
      path.join(project, 'src', 'nested', 'secret.txt'),
      'ignored in nested',
    );
    fs.writeFileSync(path.join(project, 'src', 'nested', 'ok.txt'), 'kept');

    const state = {};
    const discovered = [];
    for await (const item of walkUploadItems([project], dir, {
      git: true,
      excludePatterns: ['*.tmp'],
      state,
    })) {
      discovered.push(item.relativePath);
    }

    assert.deepEqual(discovered.sort(), [
      'repo/important.log',
      'repo/keep.txt',
      'repo/src/nested/debug.log',
      'repo/src/nested/ok.txt',
      'repo/src/root-only.txt',
    ]);
    assert.deepEqual(state.skippedHidden.sort(), [
      'repo/.gitignore',
      'repo/src/nested/.gitignore',
    ]);
    assert.deepEqual(state.skippedSymlinks, []);
    assert.ok(state.excludedCount >= 6);
  });

  it('records skipped symlinks by default and safely follows in-root symlinks with root containment and cycle guards when followSymlinks is enabled', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'symlink-walk-'));
    const outsideFile = path.join(dir, 'outside-secret.txt');
    const outsideDir = path.join(dir, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'do not leak');
    fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'do not leak dir');

    const root = path.join(dir, 'bundle');
    fs.mkdirSync(path.join(root, 'real-dir'), { recursive: true });
    fs.mkdirSync(path.join(root, 'cycle-a'), { recursive: true });
    fs.mkdirSync(path.join(root, 'cycle-b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'real.txt'), 'real-content');
    fs.writeFileSync(
      path.join(root, 'real-dir', 'inside.txt'),
      'inside-content',
    );

    // In-root file and directory symlinks (safe)
    fs.symlinkSync(
      path.join(root, 'real.txt'),
      path.join(root, 'safe-file-link.txt'),
    );
    fs.symlinkSync(
      path.join(root, 'real-dir'),
      path.join(root, 'safe-dir-link'),
    );
    // Unsafe: escaping file & dir symlinks
    fs.symlinkSync(outsideFile, path.join(root, 'escape-file.txt'));
    fs.symlinkSync(outsideDir, path.join(root, 'escape-dir'));
    // Broken symlink
    fs.symlinkSync(
      path.join(root, 'does-not-exist.txt'),
      path.join(root, 'broken-link.txt'),
    );
    // Ancestor cycle: points back to root
    fs.symlinkSync(root, path.join(root, 'real-dir', 'loop-to-root'));
    // Mutual cycle: cycle-a/to-b -> cycle-b, cycle-b/to-a -> cycle-a
    fs.symlinkSync(
      path.join(root, 'cycle-b'),
      path.join(root, 'cycle-a', 'to-b'),
    );
    fs.symlinkSync(
      path.join(root, 'cycle-a'),
      path.join(root, 'cycle-b', 'to-a'),
    );

    // 1. Default mode (followSymlinks: false) skips all symlinks and reports them
    const defaultResult = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [root],
      cwd: dir,
      fetchImpl: async (_url, init) => makeMockUploadResponse(init.body),
    });

    assert.deepEqual(defaultResult.files.map((f) => f.relativePath).sort(), [
      'bundle/real-dir/inside.txt',
      'bundle/real.txt',
    ]);
    assert.deepEqual(defaultResult.skippedSymlinks.sort(), [
      'bundle/broken-link.txt',
      'bundle/cycle-a/to-b',
      'bundle/cycle-b/to-a',
      'bundle/escape-dir',
      'bundle/escape-file.txt',
      'bundle/real-dir/loop-to-root',
      'bundle/safe-dir-link',
      'bundle/safe-file-link.txt',
    ]);

    // 2. followSymlinks: true follows safe in-root symlinks and skips unsafe/broken/cyclic ones
    const followResult = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [root],
      cwd: dir,
      followSymlinks: true,
      fetchImpl: async (_url, init) => makeMockUploadResponse(init.body),
    });

    assert.deepEqual(followResult.files.map((f) => f.relativePath).sort(), [
      'bundle/real-dir/inside.txt',
      'bundle/real.txt',
      'bundle/safe-dir-link/inside.txt',
      'bundle/safe-file-link.txt',
    ]);
    assert.deepEqual(followResult.skippedSymlinks.sort(), [
      'bundle/broken-link.txt',
      'bundle/cycle-a/to-b/to-a',
      'bundle/cycle-b/to-a/to-b',
      'bundle/escape-dir',
      'bundle/escape-file.txt',
      'bundle/real-dir/loop-to-root',
      'bundle/safe-dir-link/loop-to-root',
    ]);
    assert.deepEqual(
      [...defaultResult.skippedSymlinkDetails].sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
      [
        { path: 'bundle/broken-link.txt', reason: 'not_followed' },
        { path: 'bundle/cycle-a/to-b', reason: 'not_followed' },
        { path: 'bundle/cycle-b/to-a', reason: 'not_followed' },
        { path: 'bundle/escape-dir', reason: 'not_followed' },
        { path: 'bundle/escape-file.txt', reason: 'not_followed' },
        { path: 'bundle/real-dir/loop-to-root', reason: 'not_followed' },
        { path: 'bundle/safe-dir-link', reason: 'not_followed' },
        { path: 'bundle/safe-file-link.txt', reason: 'not_followed' },
      ],
    );
    assert.deepEqual(
      [...followResult.skippedSymlinkDetails].sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
      [
        { path: 'bundle/broken-link.txt', reason: 'broken' },
        { path: 'bundle/cycle-a/to-b/to-a', reason: 'cycle' },
        { path: 'bundle/cycle-b/to-a/to-b', reason: 'cycle' },
        { path: 'bundle/escape-dir', reason: 'outside_root' },
        { path: 'bundle/escape-file.txt', reason: 'outside_root' },
        { path: 'bundle/real-dir/loop-to-root', reason: 'cycle' },
        { path: 'bundle/safe-dir-link/loop-to-root', reason: 'cycle' },
      ],
    );
  });

  it('loads ancestor .gitignore and .git/info/exclude rules for nested folders while keeping --exclude input-root-relative', async () => {
    const outerDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ancestor-gitignore-'),
    );
    // Above-repo .gitignore must NEVER be read
    fs.writeFileSync(path.join(outerDir, '.gitignore'), 'never-ignored.txt\n');

    const repoRoot = path.join(outerDir, 'monorepo');
    const pkgDir = path.join(repoRoot, 'packages');
    const webDir = path.join(pkgDir, 'web');
    fs.mkdirSync(path.join(repoRoot, '.git', 'info'), { recursive: true });
    fs.mkdirSync(path.join(webDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(webDir, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(repoRoot, '.git', 'info', 'exclude'),
      '*.secret\n!keep.secret\n',
    );
    fs.writeFileSync(
      path.join(repoRoot, '.gitignore'),
      [
        '*.log',
        '/packages/web/dist/',
        '!packages/web/keep.log',
        'keep.secret',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(pkgDir, '.gitignore'), '*.cache\n!ok.cache\n');
    fs.writeFileSync(
      path.join(webDir, '.gitignore'),
      'local-ignored.txt\n!src/debug.log\n',
    );

    fs.writeFileSync(path.join(webDir, 'never-ignored.txt'), 'kept');
    fs.writeFileSync(path.join(webDir, 'app.log'), 'ignored by root');
    fs.writeFileSync(path.join(webDir, 'keep.log'), 'negated by root');
    fs.writeFileSync(path.join(webDir, 'token.secret'), 'ignored by exclude');
    fs.writeFileSync(
      path.join(webDir, 'keep.secret'),
      're-ignored by root .gitignore overriding info/exclude',
    );
    fs.writeFileSync(path.join(webDir, 'data.cache'), 'ignored by packages');
    fs.writeFileSync(path.join(webDir, 'ok.cache'), 'negated by packages');
    fs.writeFileSync(path.join(webDir, 'local-ignored.txt'), 'local ignore');
    fs.writeFileSync(path.join(webDir, 'exclude-me.txt'), 'cli --exclude');
    fs.writeFileSync(path.join(webDir, 'dist', 'bundle.js'), 'dist ignored');
    fs.writeFileSync(path.join(webDir, 'src', 'index.js'), 'kept');
    fs.writeFileSync(
      path.join(webDir, 'src', 'debug.log'),
      'negated by web .gitignore',
    );

    const state = {};
    const discovered = [];
    for await (const item of walkUploadItems([webDir], repoRoot, {
      git: true,
      excludePatterns: ['exclude-me.txt'],
      state,
    })) {
      discovered.push(item.relativePath);
    }

    assert.deepEqual(discovered.sort(), [
      'web/keep.log',
      'web/never-ignored.txt',
      'web/ok.cache',
      'web/src/debug.log',
      'web/src/index.js',
    ]);
    assert.equal(state.excludedCount, 7);
  });

  it('evaluates ancestor .gitignore rules for direct file and root directory arguments and caches reads across inputs', async () => {
    const repoRoot = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'direct-file-git-'),
    );
    const webDir = path.join(repoRoot, 'packages', 'web');
    fs.mkdirSync(path.join(repoRoot, '.git', 'info'), { recursive: true });
    fs.mkdirSync(path.join(webDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(webDir, 'src'), { recursive: true });

    const rootGitignore = path.join(repoRoot, '.gitignore');
    const infoExclude = path.join(repoRoot, '.git', 'info', 'exclude');
    fs.writeFileSync(infoExclude, '*.secret\n');
    fs.writeFileSync(
      rootGitignore,
      ['dist/', '*.log', '!packages/web/keep.log'].join('\n'),
    );

    const ignoredDistFile = path.join(webDir, 'dist', 'bundle.js');
    const ignoredLogFile = path.join(webDir, 'app.log');
    const ignoredSecretFile = path.join(webDir, 'api.secret');
    const negatedLogFile = path.join(webDir, 'keep.log');
    const keptSrcFile = path.join(webDir, 'src', 'app.js');
    fs.writeFileSync(ignoredDistFile, 'ignored dir');
    fs.writeFileSync(ignoredLogFile, 'ignored log');
    fs.writeFileSync(ignoredSecretFile, 'ignored secret');
    fs.writeFileSync(negatedLogFile, 'negated');
    fs.writeFileSync(keptSrcFile, 'kept');

    const originalReadFile = fs.promises.readFile;
    let rootGitignoreReads = 0;
    let infoExcludeReads = 0;
    fs.promises.readFile = async (filePath, ...rest) => {
      if (filePath === rootGitignore) rootGitignoreReads += 1;
      if (filePath === infoExclude) infoExcludeReads += 1;
      return originalReadFile.call(fs.promises, filePath, ...rest);
    };

    try {
      const state = {};
      const discovered = [];
      for await (const item of walkUploadItems(
        [
          ignoredDistFile,
          ignoredLogFile,
          ignoredSecretFile,
          negatedLogFile,
          keptSrcFile,
          path.join(webDir, 'dist'),
        ],
        repoRoot,
        { git: true, state },
      )) {
        discovered.push(item.relativePath);
      }

      assert.deepEqual(discovered.sort(), ['app.js', 'keep.log']);
      assert.equal(state.excludedCount, 4);
      assert.equal(
        rootGitignoreReads,
        1,
        'Expected root .gitignore to be read once and cached across inputs',
      );
      assert.equal(
        infoExcludeReads,
        1,
        'Expected .git/info/exclude to be read once and cached across inputs',
      );
    } finally {
      fs.promises.readFile = originalReadFile;
    }
  });

  it('supports .git worktree files with commondir and works outside any Git repository', async () => {
    const baseDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'worktree-git-'));
    const mainRepo = path.join(baseDir, 'main-repo');
    const worktreeGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(path.join(mainRepo, '.git', 'info'), { recursive: true });
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(
      path.join(mainRepo, '.git', 'info', 'exclude'),
      '*.wt-secret\n',
    );

    const worktreeRoot = path.join(baseDir, 'wt1');
    const nested = path.join(worktreeRoot, 'apps', 'cli');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(
      path.join(worktreeRoot, '.git'),
      `gitdir: ${worktreeGitDir}\n`,
    );
    fs.writeFileSync(path.join(worktreeRoot, '.gitignore'), '*.tmp\n');
    fs.writeFileSync(path.join(nested, 'keep.js'), 'ok');
    fs.writeFileSync(path.join(nested, 'drop.tmp'), 'ignored by .gitignore');
    fs.writeFileSync(
      path.join(nested, 'token.wt-secret'),
      'ignored by common info/exclude',
    );

    const wtState = {};
    const wtDiscovered = [];
    for await (const item of walkUploadItems([nested], worktreeRoot, {
      git: true,
      state: wtState,
    })) {
      wtDiscovered.push(item.relativePath);
    }
    assert.deepEqual(wtDiscovered, ['cli/keep.js']);
    assert.equal(wtState.excludedCount, 2);

    // Outside any Git repository: parent .gitignore is ignored, local .gitignore still applies
    const nonRepoParent = path.join(baseDir, 'plain-parent');
    const nonRepoTarget = path.join(nonRepoParent, 'folder');
    fs.mkdirSync(nonRepoTarget, { recursive: true });
    fs.writeFileSync(path.join(nonRepoParent, '.gitignore'), 'keep.txt\n');
    fs.writeFileSync(path.join(nonRepoTarget, '.gitignore'), '*.bak\n');
    fs.writeFileSync(path.join(nonRepoTarget, 'keep.txt'), 'ok');
    fs.writeFileSync(path.join(nonRepoTarget, 'drop.bak'), 'ignored locally');

    const plainState = {};
    const plainDiscovered = [];
    for await (const item of walkUploadItems([nonRepoTarget], nonRepoParent, {
      git: true,
      state: plainState,
    })) {
      plainDiscovered.push(item.relativePath);
    }
    assert.deepEqual(plainDiscovered, ['folder/keep.txt']);
    assert.equal(plainState.excludedCount, 1);
  });
});
