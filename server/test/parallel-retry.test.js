const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-retry-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(root, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');
const { app, stateStore } = require('../index');
after(async () => {
  await stateStore.writeQueue;
  fs.rmSync(root, { recursive: true, force: true });
});

test('retry after completion returns the original file without starting another transfer', async () => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  async function send(filename = 'test.txt') {
    const form = new FormData();
    for (const [key, value] of Object.entries({ fileId: 'retry_123', chunkIndex: '0', totalChunks: '1', chunkSize: '4', filename, relativePath: filename, fileSize: '4' })) form.append(key, value);
    form.append('chunk', new Blob(['test']), filename);
    return fetch(url, { method: 'POST', body: form });
  }
  try {
    const first = await send();
    const original = await first.json();
    assert.equal(original.completed, true);
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.deepEqual((await retry.json()).file, original.file);
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'test.txt'), 'utf8'), 'test');
    assert.deepEqual(fs.readdirSync(path.join(root, 'uploads')), ['test.txt']);
    assert.equal((await send('other.txt')).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('concurrent streamed chunks are assembled at their correct offsets', async () => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  const size = 1024 * 1024;
  try {
    const results = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ fileId: 'stream_concurrent', chunkIndex: String(index), totalChunks: '6', chunkSize: String(size), filename: 'concurrent.bin', fileSize: String(size * 6) })) form.append(key, value);
      form.append('chunk', new Blob([Buffer.alloc(size, index + 1)]), 'concurrent.bin');
      const response = await fetch(url, { method: 'POST', body: form });
      assert.equal(response.status, 200);
      return response.json();
    }));
    assert.equal(results.filter(result => result.completed).length, 1);
    const output = fs.readFileSync(path.join(root, 'uploads', 'concurrent.bin'));
    assert.equal(output.length, size * 6);
    for (let i = 0; i < 6; i++) assert.ok(output.subarray(i * size, (i + 1) * size).equals(Buffer.alloc(size, i + 1)));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('rejects truncated chunks and conflicting size or path metadata before publishing', async () => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  async function send(payload, fields = {}) {
    const form = new FormData();
    const parameters = {
      fileId: 'integrity_guard', chunkIndex: '0', totalChunks: '2', chunkSize: '4',
      filename: 'integrity.bin', relativePath: 'integrity.bin', fileSize: '8', ...fields,
    };
    for (const [key, value] of Object.entries(parameters)) form.append(key, value);
    form.append('chunk', new Blob([payload]), parameters.filename);
    return fetch(url, { method: 'POST', body: form });
  }
  try {
    for (const invalidSize of ['-1', '1.5', '9007199254740992', '']) {
      assert.equal((await send('test', { fileSize: invalidSize })).status, 400);
    }
    assert.equal((await send('test', { totalChunks: '3' })).status, 400);
    assert.equal((await send('a')).status, 400);
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'integrity.bin')), false);
    assert.equal((await send('abcd')).status, 200);
    assert.equal((await send('efg', { chunkIndex: '1', fileSize: '7' })).status, 409);
    assert.equal((await send('efgh', { chunkIndex: '1', relativePath: 'other.bin' })).status, 409);
    assert.equal((await send('b', { chunkIndex: '1' })).status, 400);
    const complete = await send('efgh', { chunkIndex: '1' });
    assert.equal(complete.status, 200);
    assert.equal((await complete.json()).completed, true);
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'integrity.bin'), 'utf8'), 'abcdefgh');
    assert.equal((await send('efg', { chunkIndex: '1', fileSize: '7' })).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('supports legacy uploads without fileSize and checks assembled size before replacing a file', async () => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  async function send(fileId, filename, index, payload) {
    const form = new FormData();
    for (const [key, value] of Object.entries({ fileId, filename, relativePath: `integrity/${filename}`, chunkIndex: String(index), totalChunks: '2', chunkSize: '4' })) form.append(key, value);
    form.append('chunk', new Blob([payload]), filename);
    return fetch(url, { method: 'POST', body: form });
  }
  try {
    assert.equal((await send('legacy_size', 'legacy.bin', 1, 'ef')).status, 200);
    const complete = await send('legacy_size', 'legacy.bin', 0, 'abcd');
    assert.equal(complete.status, 200);
    assert.equal((await complete.json()).file.size, 6);
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'integrity', 'legacy.bin'), 'utf8'), 'abcdef');

    const originalPath = path.join(root, 'uploads', 'integrity', 'existing.bin');
    fs.writeFileSync(originalPath, 'original');
    assert.equal((await send('invalid_final_size', 'existing.bin', 1, 'ef')).status, 200);
    const partPath = path.join(root, 'uploads', 'integrity', '.existing.bin.invalid_final_size.part');
    fs.truncateSync(partPath, 12);
    const rejected = await send('invalid_final_size', 'existing.bin', 0, 'abcd');
    assert.equal(rejected.status, 400);
    assert.equal(fs.readFileSync(originalPath, 'utf8'), 'original');
    assert.equal(fs.existsSync(partPath), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
