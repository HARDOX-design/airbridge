const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-parallel-limits-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(root, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');

const { app, stateStore } = require('../index');
const { createFilesRouter } = require('../routes/files');

after(async () => {
  await stateStore.writeQueue;
  fs.rmSync(root, { recursive: true, force: true });
});

function countOpenPartDescriptors() {
  if (process.platform !== 'linux') return 0;
  const fdDir = `/proc/${process.pid}/fd`;
  let openPartFds = 0;
  for (const entry of fs.readdirSync(fdDir)) {
    try {
      const target = fs.readlinkSync(path.join(fdDir, entry));
      if (target.endsWith('.part')) openPartFds++;
    } catch {
      // Descriptor closed between readdir and readlink
    }
  }
  return openPartFds;
}

async function postParallelChunk(url, fields, payload, headers = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, String(value));
  }
  form.append('chunk', new Blob([payload]), fields.filename);
  return fetch(url, { method: 'POST', headers, body: form });
}

test('caps per-IP concurrent incomplete parallel uploads, retains zero open .part fds, and allows multi-chunk completion', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;

  try {
    const statuses = [];
    for (let i = 1; i <= 25; i++) {
      const res = await postParallelChunk(
        url,
        {
          fileId: `fdprobe_${String(i).padStart(4, '0')}`,
          chunkIndex: '0',
          totalChunks: '2',
          chunkSize: '1',
          filename: `probe_${i}.txt`,
          relativePath: `probe_${i}.txt`,
          fileSize: '2',
        },
        'A',
        { 'X-AirBridge-Simulated-Peer': '1' },
      );
      statuses.push(res.status);
    }

    assert.equal(
      statuses.slice(0, 16).every((s) => s === 200),
      true,
      `Expected first 16 requests to succeed, got: ${statuses.slice(0, 16)}`,
    );
    assert.equal(
      statuses.slice(16).every((s) => s === 429),
      true,
      `Expected requests 17..25 to return 429, got: ${statuses.slice(16)}`,
    );

    // Idle incomplete transfers must not retain any open .part file descriptors
    assert.equal(countOpenPartDescriptors(), 0);

    // Completing an existing active transfer still succeeds and frees a slot
    const completeRes = await postParallelChunk(
      url,
      {
        fileId: 'fdprobe_0001',
        chunkIndex: '1',
        totalChunks: '2',
        chunkSize: '1',
        filename: 'probe_1.txt',
        relativePath: 'probe_1.txt',
        fileSize: '2',
      },
      'B',
      { 'X-AirBridge-Simulated-Peer': '1' },
    );
    assert.equal(completeRes.status, 200);
    const completeBody = await completeRes.json();
    assert.equal(completeBody.completed, true);
    assert.equal(
      fs.readFileSync(path.join(root, 'uploads', 'probe_1.txt'), 'utf8'),
      'AB',
    );

    // Now that one slot is freed, a new multi-chunk upload succeeds end-to-end
    const newChunk0 = await postParallelChunk(
      url,
      {
        fileId: 'freed_slot_upload',
        chunkIndex: '0',
        totalChunks: '2',
        chunkSize: '3',
        filename: 'freed.txt',
        relativePath: 'freed.txt',
        fileSize: '6',
      },
      'abc',
      { 'X-AirBridge-Simulated-Peer': '1' },
    );
    assert.equal(newChunk0.status, 200);
    assert.equal(countOpenPartDescriptors(), 0);

    const newChunk1 = await postParallelChunk(
      url,
      {
        fileId: 'freed_slot_upload',
        chunkIndex: '1',
        totalChunks: '2',
        chunkSize: '3',
        filename: 'freed.txt',
        relativePath: 'freed.txt',
        fileSize: '6',
      },
      'def',
      { 'X-AirBridge-Simulated-Peer': '1' },
    );
    assert.equal(newChunk1.status, 200);
    assert.equal((await newChunk1.json()).completed, true);
    assert.equal(
      fs.readFileSync(path.join(root, 'uploads', 'freed.txt'), 'utf8'),
      'abcdef',
    );
    assert.equal(countOpenPartDescriptors(), 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('enforces global active transfer cap (503) across IPs and per-IP new transfer creation rate limit (429) without throttling existing chunks', async () => {
  const customUploadsDir = path.join(root, 'custom-uploads');
  const customChunksDir = path.join(root, 'custom-chunks');
  fs.mkdirSync(customUploadsDir, { recursive: true });
  fs.mkdirSync(customChunksDir, { recursive: true });

  const chunkUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, customChunksDir),
      filename: (_req, _file, cb) =>
        cb(
          null,
          `chunk_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`,
        ),
    }),
  });

  const routerApp = express();
  // Allow test requests to simulate distinct peer IPs via header
  routerApp.use((req, _res, next) => {
    const testIp = req.headers['x-test-ip'];
    if (testIp) {
      Object.defineProperty(req, 'socket', {
        value: { remoteAddress: String(testIp) },
        configurable: true,
      });
    }
    next();
  });

  routerApp.use(
    '/api',
    createFilesRouter({
      UPLOADS_DIR: customUploadsDir,
      CHUNKS_TEMP_DIR: customChunksDir,
      upload: chunkUpload,
      chunkUpload,
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: {
        getState: () => ({ roomSettings: { allowUploads: true } }),
        save: () => {},
      },
      maxActiveTransfersPerIp: 2,
      maxActiveTransfersGlobal: 3,
      maxNewTransfersPerIp: 4,
      newTransferRateWindowMs: 60000,
    }),
  );

  const server = http.createServer(routerApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;

  try {
    // Peer A opens 2 incomplete transfers (hits per-IP cap = 2)
    for (let i = 1; i <= 2; i++) {
      const res = await postParallelChunk(
        url,
        {
          fileId: `peerA_${i}`,
          chunkIndex: '0',
          totalChunks: '2',
          chunkSize: '1',
          filename: `a${i}.txt`,
          fileSize: '2',
        },
        'A',
        { 'x-test-ip': '10.0.0.1' },
      );
      assert.equal(res.status, 200);
    }

    // Peer A's 3rd concurrent transfer hits per-IP cap -> 429
    const peerAOver = await postParallelChunk(
      url,
      {
        fileId: 'peerA_3',
        chunkIndex: '0',
        totalChunks: '2',
        chunkSize: '1',
        filename: 'a3.txt',
        fileSize: '2',
      },
      'A',
      { 'x-test-ip': '10.0.0.1' },
    );
    assert.equal(peerAOver.status, 429);
    assert.ok(Number(peerAOver.headers.get('retry-after')) >= 1);

    // Peer B opens 1 incomplete transfer (global count now = 3, hits global cap)
    const peerB1 = await postParallelChunk(
      url,
      {
        fileId: 'peerB_1',
        chunkIndex: '0',
        totalChunks: '2',
        chunkSize: '1',
        filename: 'b1.txt',
        fileSize: '2',
      },
      'B',
      { 'x-test-ip': '10.0.0.2' },
    );
    assert.equal(peerB1.status, 200);

    // Peer C tries to open a transfer while global cap (3) is full -> 503
    const peerCOver = await postParallelChunk(
      url,
      {
        fileId: 'peerC_1',
        chunkIndex: '0',
        totalChunks: '2',
        chunkSize: '1',
        filename: 'c1.txt',
        fileSize: '2',
      },
      'C',
      { 'x-test-ip': '10.0.0.3' },
    );
    assert.equal(peerCOver.status, 503);
    assert.ok(Number(peerCOver.headers.get('retry-after')) >= 1);

    // Finish Peer B's transfer to free 1 global slot
    const peerB1Done = await postParallelChunk(
      url,
      {
        fileId: 'peerB_1',
        chunkIndex: '1',
        totalChunks: '2',
        chunkSize: '1',
        filename: 'b1.txt',
        fileSize: '2',
      },
      '2',
      { 'x-test-ip': '10.0.0.2' },
    );
    assert.equal(peerB1Done.status, 200);
    assert.equal((await peerB1Done.json()).completed, true);

    // Peer D creates and completes 4 multi-chunk transfers (3 chunks each = 12 requests).
    // Existing-transfer chunk writes must NOT be throttled by maxNewTransfersPerIp = 4.
    for (let t = 1; t <= 4; t++) {
      for (let c = 0; c < 3; c++) {
        const res = await postParallelChunk(
          url,
          {
            fileId: `peerD_t${t}`,
            chunkIndex: String(c),
            totalChunks: '3',
            chunkSize: '2',
            filename: `d${t}.txt`,
            fileSize: '6',
          },
          `c${c}`,
          { 'x-test-ip': '10.0.0.4' },
        );
        assert.equal(
          res.status,
          200,
          `Expected transfer ${t} chunk ${c} to succeed`,
        );
      }
    }

    // Peer D's 5th brand-new transfer within the rate window -> 429
    const peerDRateLimited = await postParallelChunk(
      url,
      {
        fileId: 'peerD_t5',
        chunkIndex: '0',
        totalChunks: '1',
        chunkSize: '2',
        filename: 'd5.txt',
        fileSize: '2',
      },
      'xx',
      { 'x-test-ip': '10.0.0.4' },
    );
    assert.equal(peerDRateLimited.status, 429);
    assert.ok(Number(peerDRateLimited.headers.get('retry-after')) >= 1);
    assert.equal(countOpenPartDescriptors(), 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('default new-transfer rate limit accommodates high-volume rapid multi-file folder uploads (>100 files)', async () => {
  const bulkUploadsDir = path.join(root, 'bulk-uploads');
  const bulkChunksDir = path.join(root, 'bulk-chunks');
  fs.mkdirSync(bulkUploadsDir, { recursive: true });
  fs.mkdirSync(bulkChunksDir, { recursive: true });

  const bulkChunkUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, bulkChunksDir),
      filename: (_req, _file, cb) =>
        cb(
          null,
          `chunk_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`,
        ),
    }),
  });

  const routerApp = express();
  routerApp.use(
    '/api',
    createFilesRouter({
      UPLOADS_DIR: bulkUploadsDir,
      CHUNKS_TEMP_DIR: bulkChunksDir,
      upload: bulkChunkUpload,
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: {
        getState: () => ({ roomSettings: { allowUploads: true } }),
        save: () => {},
      },
    }),
  );

  const server = http.createServer(routerApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;

  try {
    for (let i = 1; i <= 100; i++) {
      const res = await postParallelChunk(
        url,
        {
          fileId: `bulk_video_${String(i).padStart(4, '0')}`,
          chunkIndex: '0',
          totalChunks: '1',
          chunkSize: '4',
          filename: `clip_${i}.mp4`,
          relativePath: `100 Days challenge/clip_${i}.mp4`,
          fileSize: '4',
        },
        'data',
        { 'X-AirBridge-Simulated-Peer': '1' },
      );
      assert.equal(
        res.status,
        200,
        `Expected file ${i}/100 to succeed without 429, got ${res.status}`,
      );
    }
    assert.equal(countOpenPartDescriptors(), 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
