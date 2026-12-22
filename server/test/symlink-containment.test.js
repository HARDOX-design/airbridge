const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-symlink-'));
const vault = path.join(root, 'vault');
const outside = path.join(root, 'outside');
fs.mkdirSync(vault);
fs.mkdirSync(outside);
fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret');
let symlinksAvailable = true;
try {
  fs.symlinkSync(outside, path.join(vault, 'linked-dir'), 'dir');
  fs.symlinkSync(
    path.join(outside, 'secret.txt'),
    path.join(vault, 'linked-file'),
  );
} catch (err) {
  if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  symlinksAvailable = false;
}
process.env.AIRBRIDGE_UPLOADS_DIR = vault;
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');
process.env.NODE_ENV = 'test';
const { app, stateStore } = require('../index');
const http = require('http');

test(
  'rejects symlink paths in downloads and uploads and omits them from archives',
  { skip: !symlinksAvailable },
  async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal((await fetch(`${base}/api/files/linked-file`)).status, 403);
      assert.equal(
        (await fetch(`${base}/api/files/linked-dir/secret.txt`)).status,
        403,
      );
      assert.equal(
        (await fetch(`${base}/api/download-folder/linked-dir`)).status,
        403,
      );
      const list = await (await fetch(`${base}/api/files`)).json();
      assert.ok(!list.files.some((file) => file.name.startsWith('linked-')));
      const zip = Buffer.from(
        await (
          await fetch(`${base}/api/download-zip?compress=0`)
        ).arrayBuffer(),
      );
      assert.ok(!zip.includes(Buffer.from('outside-secret')));
      assert.ok(!zip.includes(Buffer.from('linked-file')));
      const form = new FormData();
      form.append('paths', JSON.stringify(['linked-dir/new.txt']));
      form.append('files', new Blob(['bad']), 'new.txt');
      assert.equal(
        (await fetch(`${base}/api/upload`, { method: 'POST', body: form }))
          .status,
        403,
      );
      assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
      const chunk = new FormData();
      for (const [key, value] of Object.entries({
        fileId: 'safe-id',
        chunkIndex: '0',
        totalChunks: '1',
        chunkSize: '3',
        filename: 'new.txt',
        relativePath: 'linked-dir/new.txt',
        fileSize: '3',
      }))
        chunk.append(key, value);
      chunk.append('chunk', new Blob(['bad']), 'new.txt');
      assert.equal(
        (
          await fetch(`${base}/api/upload-parallel`, {
            method: 'POST',
            body: chunk,
          })
        ).status,
        403,
      );
      assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await stateStore.writeQueue;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
