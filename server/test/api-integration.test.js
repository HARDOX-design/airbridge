const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-api-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const { app, stateStore } = require('../index');

describe('API & WebSocket Integration Tests', () => {
  it('runs integration tests against an isolated server instance', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. GET /api/info
      const res = await fetch(`${baseUrl}/api/info`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.hostname);
      assert.equal(data.isHost, true);
      assert.equal(typeof data.officeSecurity.enabled, 'boolean');

      // 2. Office Security PIN verification
      const state = stateStore.getState();
      const prevEnabled = state.officeSecurity.enabled;
      const testPin = '9191';

      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = testPin;

      const badRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '0000' }),
      });
      assert.equal(badRes.status, 401);

      const goodRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: testPin }),
      });
      assert.equal(goodRes.status, 200);
      const goodData = await goodRes.json();
      assert.equal(goodData.success, true);
      assert.ok(goodData.token);

      state.officeSecurity.enabled = prevEnabled;
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects dot-prefixed paths across upload, download, folder, manifest, and delete endpoints while allowing normal files', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const peerHeaders = { 'X-AirBridge-Simulated-Peer': '1' };

    try {
      // 1. POST /api/upload rejects top-level dotfile, nested dotfile, and dot-directory
      for (const [filename, relPath] of [
        ['.hidden_marker.txt', null],
        ['secret.txt', 'sub/.secret.txt'],
        ['config', '.git/config'],
      ]) {
        const form = new FormData();
        if (relPath) {
          form.append('paths', JSON.stringify([relPath]));
        }
        form.append(
          'files',
          new Blob(['TEST'], { type: 'text/plain' }),
          filename,
        );
        const res = await fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          headers: peerHeaders,
          body: form,
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 for POST /api/upload with ${relPath || filename}`,
        );
      }
      assert.equal(
        fs.existsSync(path.join(uploadsDir, '.hidden_marker.txt')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'sub', '.secret.txt')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, '.git', 'config')),
        false,
      );

      // 2. POST /api/upload-parallel rejects dot-prefixed paths
      for (const target of [
        '.hidden_parallel.txt',
        'nested/.hidden/chunk.bin',
      ]) {
        const chunkForm = new FormData();
        chunkForm.append('fileId', 'dot_reject_test_1');
        chunkForm.append('chunkIndex', '0');
        chunkForm.append('totalChunks', '1');
        chunkForm.append('chunkSize', '4');
        chunkForm.append('fileSize', '4');
        chunkForm.append('filename', path.basename(target));
        chunkForm.append('relativePath', target);
        chunkForm.append('chunk', new Blob(['TEST']), 'chunk');

        const res = await fetch(`${baseUrl}/api/upload-parallel`, {
          method: 'POST',
          headers: peerHeaders,
          body: chunkForm,
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 for POST /api/upload-parallel with ${target}`,
        );
      }

      // 3. Seed hidden files/directories on disk to verify download, folder, manifest, and delete routes return 403
      fs.mkdirSync(path.join(uploadsDir, '.hidden_dir'), { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, '.hidden_marker.txt'), 'TEST');
      fs.writeFileSync(
        path.join(uploadsDir, '.active.bin.abc123.part'),
        'PARTIAL',
      );
      fs.writeFileSync(
        path.join(uploadsDir, '.hidden_dir', 'inside.txt'),
        'SECRET',
      );

      // GET /api/files hides dotfiles
      const listRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(
        listData.files.some((f) => f.name.startsWith('.')),
        false,
      );

      // GET /api/files/*, /api/files-ranged/*, /api/files-raw/* reject dotfiles, %2e encoding, and .part files
      for (const endpoint of [
        '/api/files/.hidden_marker.txt',
        '/api/files/%2ehidden_marker.txt',
        '/api/files-ranged/.hidden_marker.txt',
        '/api/files-raw/.hidden_marker.txt',
        '/api/files/.active.bin.abc123.part',
        '/api/files/.hidden_dir/inside.txt',
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          headers: peerHeaders,
        });
        assert.equal(res.status, 403, `Expected 403 for GET ${endpoint}`);
      }

      // GET /api/download-folder/* and /api/folder-manifest/* reject dot-prefixed folders
      for (const endpoint of [
        '/api/download-folder/.hidden_dir',
        '/api/download-folder/%2ehidden_dir',
        '/api/folder-manifest/.hidden_dir',
        '/api/folder-manifest/%2ehidden_dir',
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          headers: peerHeaders,
        });
        assert.equal(res.status, 403, `Expected 403 for GET ${endpoint}`);
      }

      // DELETE /api/files/* and POST /api/files/bulk-delete reject dot-prefixed targets
      const delRes = await fetch(`${baseUrl}/api/files/.hidden_marker.txt`, {
        method: 'DELETE',
        headers: peerHeaders,
      });
      assert.equal(delRes.status, 403);
      assert.equal(
        fs.existsSync(path.join(uploadsDir, '.hidden_marker.txt')),
        true,
      );

      const bulkDelRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { ...peerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenames: ['.hidden_marker.txt', '.hidden_dir'],
        }),
      });
      assert.equal(bulkDelRes.status, 200);
      const bulkData = await bulkDelRes.json();
      assert.equal(bulkData.deletedCount, 0);
      assert.equal(bulkData.errors.length, 2);
      assert.equal(
        fs.existsSync(path.join(uploadsDir, '.hidden_marker.txt')),
        true,
      );

      // 4. Normal filenames with interior dots (e.g. archive.tar.gz) still upload and download cleanly
      const normalForm = new FormData();
      normalForm.append(
        'files',
        new Blob(['ARCHIVE_DATA'], { type: 'application/gzip' }),
        'archive.tar.gz',
      );
      const normalUpload = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: peerHeaders,
        body: normalForm,
      });
      assert.equal(normalUpload.status, 200);

      const normalDownload = await fetch(
        `${baseUrl}/api/files/archive.tar.gz`,
        { headers: peerHeaders },
      );
      assert.equal(normalDownload.status, 200);
      assert.equal(await normalDownload.text(), 'ARCHIVE_DATA');
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('exposes freeDiskBytes and availableUploadBytes on /api/info only to authenticated clients', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevPin = state.officeSecurity.pin;
    const testPin = '7373';

    try {
      // 1. Authenticated host sees freeDiskBytes and availableUploadBytes
      const hostRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(hostRes.status, 200);
      const hostInfo = await hostRes.json();
      assert.equal(typeof hostInfo.freeDiskBytes, 'number');
      assert.equal(typeof hostInfo.availableUploadBytes, 'number');
      assert.ok(hostInfo.freeDiskBytes >= hostInfo.availableUploadBytes);

      // 2. With Office Security enabled, unauthenticated peer must NOT receive disk space fields
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = testPin;

      const unauthRes = await fetch(`${baseUrl}/api/info`, {
        headers: { 'X-AirBridge-Simulated-Peer': '1' },
      });
      assert.equal(unauthRes.status, 200);
      const unauthInfo = await unauthRes.json();
      assert.equal(unauthInfo.officeSecurity.requiresAuth, true);
      assert.equal(unauthInfo.freeDiskBytes, undefined);
      assert.equal(unauthInfo.availableUploadBytes, undefined);

      // 3. After authenticating via PIN, peer receives disk space fields
      const verifyRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
        },
        body: JSON.stringify({ pin: testPin }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyData = await verifyRes.json();
      assert.ok(verifyData.token);

      const authedPeerRes = await fetch(`${baseUrl}/api/info`, {
        headers: {
          'X-AirBridge-Simulated-Peer': '1',
          Authorization: `Bearer ${verifyData.token}`,
        },
      });
      assert.equal(authedPeerRes.status, 200);
      const authedPeerInfo = await authedPeerRes.json();
      assert.equal(authedPeerInfo.officeSecurity.requiresAuth, false);
      assert.equal(typeof authedPeerInfo.freeDiskBytes, 'number');
      assert.equal(typeof authedPeerInfo.availableUploadBytes, 'number');
      assert.ok(
        authedPeerInfo.freeDiskBytes >= authedPeerInfo.availableUploadBytes,
      );
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      state.officeSecurity.pin = prevPin;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
