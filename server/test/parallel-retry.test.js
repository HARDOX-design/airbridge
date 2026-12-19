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

test('POST /api/upload-parallel verifies expectedSha256 before placement and preserves overwritten files on mismatch', async () => {
  const crypto = require('crypto');
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
  stateStore.getState().roomSettings.collisionPolicy = 'overwrite';

  async function sendChunk(fileId, filename, index, totalChunks, chunkSize, fileSize, payload, expectedSha256) {
    const form = new FormData();
    const fields = {
      fileId,
      filename,
      relativePath: filename,
      chunkIndex: String(index),
      totalChunks: String(totalChunks),
      chunkSize: String(chunkSize),
      fileSize: String(fileSize),
    };
    if (expectedSha256) fields.expectedSha256 = expectedSha256;
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('chunk', new Blob([payload]), filename);
    return fetch(url, { method: 'POST', body: form });
  }

  try {
    // 1. Matching SHA-256 sent only on the final chunk succeeds
    const validPayload = 'abcdefgh';
    const validHash = crypto.createHash('sha256').update(validPayload).digest('hex');
    assert.equal((await sendChunk('sha_ok_1', 'verified.bin', 0, 2, 4, 8, 'abcd')).status, 200);
    const okRes = await sendChunk('sha_ok_1', 'verified.bin', 1, 2, 4, 8, 'efgh', validHash);
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json()).completed, true);
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'verified.bin'), 'utf8'), validPayload);

    // 2. Mismatched SHA-256 rejects with 400, removes .part, and preserves existing file under overwrite policy
    const existingPath = path.join(root, 'uploads', 'preserve.bin');
    fs.writeFileSync(existingPath, 'original-good-content');
    const wrongHash = '0'.repeat(64);
    assert.equal((await sendChunk('sha_bad_1', 'preserve.bin', 0, 2, 4, 8, '1234')).status, 200);
    const badRes = await sendChunk('sha_bad_1', 'preserve.bin', 1, 2, 4, 8, '5678', wrongHash);
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.error, 'Checksum mismatch: file corrupted in transit');
    assert.equal(fs.readFileSync(existingPath, 'utf8'), 'original-good-content');
    const partPath = path.join(root, 'uploads', '.preserve.bin.sha_bad_1.part');
    assert.equal(fs.existsSync(partPath), false);
  } finally {
    stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
    await new Promise(resolve => server.close(resolve));
  }
});

test('POST /api/upload verifies optional expectedSha256s and unlinks mismatched files', async () => {
  const crypto = require('crypto');
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload`;

  try {
    // 1. Valid expectedSha256s succeeds
    const okForm = new FormData();
    const okHashA = crypto.createHash('sha256').update('hello-a').digest('hex');
    const okHashB = crypto.createHash('sha256').update('hello-b').digest('hex');
    okForm.append('paths', JSON.stringify(['batch-ok-a.txt', 'batch-ok-b.txt']));
    okForm.append('expectedSha256s', JSON.stringify([okHashA, okHashB]));
    okForm.append('files', new Blob(['hello-a']), 'batch-ok-a.txt');
    okForm.append('files', new Blob(['hello-b']), 'batch-ok-b.txt');
    const okRes = await fetch(url, { method: 'POST', body: okForm });
    assert.equal(okRes.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'batch-ok-a.txt'), 'utf8'), 'hello-a');
    assert.equal(fs.readFileSync(path.join(root, 'uploads', 'batch-ok-b.txt'), 'utf8'), 'hello-b');

    // 2. Mismatched expectedSha256s returns 400 and unlinks uploaded batch files
    const badForm = new FormData();
    badForm.append('paths', JSON.stringify(['batch-bad-a.txt', 'batch-bad-b.txt']));
    badForm.append('expectedSha256s', JSON.stringify([okHashA, 'f'.repeat(64)]));
    badForm.append('files', new Blob(['hello-a']), 'batch-bad-a.txt');
    badForm.append('files', new Blob(['corrupted-b']), 'batch-bad-b.txt');
    const badRes = await fetch(url, { method: 'POST', body: badForm });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.error, 'Checksum mismatch: file corrupted in transit');
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'batch-bad-a.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'batch-bad-b.txt')), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
