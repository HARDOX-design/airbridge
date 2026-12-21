const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-direct-stream-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(root, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');

const { app, stateStore } = require('../index');
const { CHUNKS_TEMP_DIR } = require('../lib/chunkReaper');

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

test('standard parallel upload streams directly to .part and keeps CHUNKS_TEMP_DIR empty', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;

  const observedTempEvents = [];
  const watcher = fs.watch(CHUNKS_TEMP_DIR, (_eventType, filename) => {
    if (filename) observedTempEvents.push(String(filename));
  });

  const chunkSize = 256 * 1024;
  const totalChunks = 4;
  const fileSize = chunkSize * totalChunks;

  try {
    assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);

    const results = await Promise.all(
      Array.from({ length: totalChunks }, async (_, index) => {
        const form = new FormData();
        form.append('fileId', 'direct_stream_empty_temp');
        form.append('chunkIndex', String(index));
        form.append('totalChunks', String(totalChunks));
        form.append('chunkSize', String(chunkSize));
        form.append('filename', 'direct.bin');
        form.append('relativePath', 'direct.bin');
        form.append('fileSize', String(fileSize));
        form.append(
          'chunk',
          new Blob([Buffer.alloc(chunkSize, index + 10)]),
          'direct.bin',
        );

        const res = await fetch(url, { method: 'POST', body: form });
        assert.equal(res.status, 200);
        return res.json();
      }),
    );

    assert.equal(results.filter((r) => r.completed).length, 1);
    assert.deepEqual(
      observedTempEvents,
      [],
      `Expected zero files created in CHUNKS_TEMP_DIR, saw: ${observedTempEvents.join(', ')}`,
    );
    assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);
    assert.equal(countOpenPartDescriptors(), 0);

    const output = fs.readFileSync(path.join(root, 'uploads', 'direct.bin'));
    assert.equal(output.length, fileSize);
    for (let i = 0; i < totalChunks; i++) {
      assert.ok(
        output
          .subarray(i * chunkSize, (i + 1) * chunkSize)
          .equals(Buffer.alloc(chunkSize, i + 10)),
      );
    }
  } finally {
    watcher.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('out-of-order multipart fields (chunk before metadata) succeed via temp fallback and clean up CHUNKS_TEMP_DIR', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;

  const chunk0 = Buffer.alloc(16 * 1024, 0x41);
  const chunk1 = Buffer.alloc(12 * 1024, 0x42);
  const totalSize = chunk0.length + chunk1.length;

  async function sendOutOfOrder(index, payload) {
    const form = new FormData();
    // Append chunk BEFORE all metadata fields
    form.append('chunk', new Blob([payload]), 'out_of_order.bin');
    form.append('fileId', 'out_of_order_fallback');
    form.append('chunkIndex', String(index));
    form.append('totalChunks', '2');
    form.append('chunkSize', String(chunk0.length));
    form.append('filename', 'out_of_order.bin');
    form.append('relativePath', 'out_of_order.bin');
    form.append('fileSize', String(totalSize));
    return fetch(url, { method: 'POST', body: form });
  }

  try {
    const res0 = await sendOutOfOrder(0, chunk0);
    assert.equal(res0.status, 200);
    assert.equal((await res0.json()).completed, false);
    assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);

    const res1 = await sendOutOfOrder(1, chunk1);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.completed, true);
    assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);
    assert.equal(countOpenPartDescriptors(), 0);

    const assembled = fs.readFileSync(
      path.join(root, 'uploads', 'out_of_order.bin'),
    );
    assert.ok(assembled.equals(Buffer.concat([chunk0, chunk1])));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('truncated, oversized, and mid-stream aborted chunks do not mark chunk received or publish corrupt files', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/api/upload-parallel`;

  const chunkSize = 64 * 1024;
  const chunk0 = Buffer.alloc(chunkSize, 0x51);
  const chunk1 = Buffer.alloc(chunkSize, 0x52);
  const fileSize = chunkSize * 2;
  const fileId = 'abort_and_trunc_guard';
  const filename = 'guarded.bin';

  async function sendChunk(index, payload) {
    const form = new FormData();
    form.append('fileId', fileId);
    form.append('chunkIndex', String(index));
    form.append('totalChunks', '2');
    form.append('chunkSize', String(chunkSize));
    form.append('filename', filename);
    form.append('relativePath', filename);
    form.append('fileSize', String(fileSize));
    form.append('chunk', new Blob([payload]), filename);
    return fetch(url, { method: 'POST', body: form });
  }

  try {
    // 1. Upload valid chunk 0
    const res0 = await sendChunk(0, chunk0);
    assert.equal(res0.status, 200);
    assert.equal((await res0.json()).completed, false);

    // 2. Truncated chunk 1 -> HTTP 400, not published
    const truncRes = await sendChunk(1, chunk1.subarray(0, 1024));
    assert.equal(truncRes.status, 400);
    assert.equal(fs.existsSync(path.join(root, 'uploads', filename)), false);
    assert.equal(countOpenPartDescriptors(), 0);

    // 3. Oversized chunk 1 -> HTTP 400, not published
    const overRes = await sendChunk(1, Buffer.alloc(chunkSize + 512, 0x53));
    assert.equal(overRes.status, 400);
    assert.equal(fs.existsSync(path.join(root, 'uploads', filename)), false);
    assert.equal(countOpenPartDescriptors(), 0);

    // 4. Mid-stream aborted chunk 1 -> raw HTTP request destroyed before boundary
    const boundary = '----AirBridgeAbortTestBoundary';
    const fields = {
      fileId,
      chunkIndex: '1',
      totalChunks: '2',
      chunkSize: String(chunkSize),
      filename,
      relativePath: filename,
      fileSize: String(fileSize),
    };
    let head = '';
    for (const [k, v] of Object.entries(fields)) {
      head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    }
    head += `--${boundary}\r\nContent-Disposition: form-data; name="chunk"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const headBuf = Buffer.from(head, 'utf8');
    const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const declaredLength = headBuf.length + chunkSize + tailBuf.length;

    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/upload-parallel',
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(declaredLength),
        },
      });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.write(headBuf);
      // Send only half of chunk 1, then abort the TCP connection mid-stream
      req.write(Buffer.alloc(chunkSize / 2, 0x99), () => {
        setTimeout(() => {
          req.destroy();
        }, 25);
      });
    });

    // Give server a moment to settle abort cleanup
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fs.existsSync(path.join(root, 'uploads', filename)), false);
    assert.equal(countOpenPartDescriptors(), 0);

    // 5. Retry chunk 1 with complete payload -> completes cleanly with uncorrupted bytes
    const retryRes = await sendChunk(1, chunk1);
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.completed, true);
    assert.equal(countOpenPartDescriptors(), 0);
    assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);

    const finalBytes = fs.readFileSync(path.join(root, 'uploads', filename));
    assert.ok(finalBytes.equals(Buffer.concat([chunk0, chunk1])));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
