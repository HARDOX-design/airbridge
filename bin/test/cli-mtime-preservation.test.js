'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-mtime-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';

const { uploadSmallBatch, uploadFileParallel } = require('../lib/upload');
const {
  downloadUrlToFile,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
} = require('../lib/receive');
const { decodeDosTimeDate, extractZipStream } = require('../lib/zipExtract');
const { server, stateStore } = require('../../server/index');

let baseUrl = '';

before(async () => {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  try {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('File modification time preservation (CLI + Node server)', () => {
  it('preserves mtime on single-file upload and download without propagating executable bits', async () => {
    const srcDir = path.join(TEST_ROOT_DIR, 'src-single');
    const outDir = path.join(TEST_ROOT_DIR, 'out-single');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const srcPath = path.join(srcDir, 'script.sh');
    fs.writeFileSync(srcPath, '#!/bin/sh\necho hello\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(srcPath, 0o755);
    }

    const expectedDate = new Date('2022-07-15T14:32:18.000Z');
    fs.utimesSync(srcPath, expectedDate, expectedDate);
    const srcStat = fs.statSync(srcPath);

    await uploadSmallBatch({
      baseUrl,
      items: [
        {
          fullPath: srcPath,
          relativePath: 'script.sh',
          filename: 'script.sh',
          size: srcStat.size,
          mtimeMs: srcStat.mtimeMs,
        },
      ],
    });

    const serverPath = path.join(UPLOADS_DIR, 'script.sh');
    const serverStat = fs.statSync(serverPath);
    assert.ok(
      Math.abs(serverStat.mtimeMs - expectedDate.getTime()) <= 1000,
      `Expected server mtime within 1s: got ${serverStat.mtimeMs}, expected ${expectedDate.getTime()}`,
    );
    if (process.platform !== 'win32') {
      assert.equal(
        serverStat.mode & 0o111,
        0,
        'Uploaded file on server must not gain executable bits',
      );
    }

    const headRes = await fetch(`${baseUrl}/api/files/script.sh`, {
      method: 'HEAD',
    });
    assert.equal(headRes.status, 200);
    const lastModified = headRes.headers.get('last-modified');
    assert.ok(lastModified, 'Node server must emit Last-Modified header');
    assert.ok(
      Math.abs(Date.parse(lastModified) - expectedDate.getTime()) <= 1000,
    );

    const destPath = path.join(outDir, 'script.sh');
    await downloadUrlToFile({
      url: `${baseUrl}/api/files/script.sh`,
      destPath,
    });

    const downloadedStat = fs.statSync(destPath);
    assert.ok(
      Math.abs(downloadedStat.mtimeMs - expectedDate.getTime()) <= 1000,
      `Expected downloaded mtime within 1s: got ${downloadedStat.mtimeMs}, expected ${expectedDate.getTime()}`,
    );
    if (process.platform !== 'win32') {
      assert.equal(
        downloadedStat.mode & 0o111,
        0,
        'Downloaded file must not gain executable bits',
      );
    }
  });

  it('preserves mtime on parallel chunked upload and download', async () => {
    const srcDir = path.join(TEST_ROOT_DIR, 'src-parallel');
    const outDir = path.join(TEST_ROOT_DIR, 'out-parallel');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const srcPath = path.join(srcDir, 'archive.bin');
    fs.writeFileSync(srcPath, Buffer.alloc(128 * 1024, 0x42));
    if (process.platform !== 'win32') {
      fs.chmodSync(srcPath, 0o755);
    }

    const expectedDate = new Date('2021-11-03T09:15:44.000Z');
    fs.utimesSync(srcPath, expectedDate, expectedDate);
    const srcStat = fs.statSync(srcPath);

    await uploadFileParallel({
      baseUrl,
      item: {
        fullPath: srcPath,
        relativePath: 'archive.bin',
        filename: 'archive.bin',
        size: srcStat.size,
        mtimeMs: srcStat.mtimeMs,
      },
      chunkSize: 32 * 1024,
      concurrency: 2,
    });

    const serverPath = path.join(UPLOADS_DIR, 'archive.bin');
    const serverStat = fs.statSync(serverPath);
    assert.ok(
      Math.abs(serverStat.mtimeMs - expectedDate.getTime()) <= 1000,
      `Expected parallel server mtime within 1s: got ${serverStat.mtimeMs}, expected ${expectedDate.getTime()}`,
    );
    if (process.platform !== 'win32') {
      assert.equal(serverStat.mode & 0o111, 0);
    }

    const destPath = path.join(outDir, 'archive.bin');
    await downloadUrlToFile({
      url: `${baseUrl}/api/files/archive.bin`,
      destPath,
    });

    const downloadedStat = fs.statSync(destPath);
    assert.ok(
      Math.abs(downloadedStat.mtimeMs - expectedDate.getTime()) <= 1000,
    );
    if (process.platform !== 'win32') {
      assert.equal(downloadedStat.mode & 0o111, 0);
    }
  });

  it('restores mtime within 2s DOS resolution during streaming ZIP extraction', async () => {
    const srcDir = path.join(TEST_ROOT_DIR, 'src-folder');
    const outDir = path.join(TEST_ROOT_DIR, 'out-folder');
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const photoPath = path.join(srcDir, 'photo.jpg');
    const notePath = path.join(srcDir, 'nested', 'note.txt');
    fs.writeFileSync(photoPath, Buffer.from('fake-jpeg-bytes'));
    fs.writeFileSync(notePath, 'trip notes', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(notePath, 0o755);
    }

    const photoDate = new Date('2020-04-12T18:22:30.000Z');
    const noteDate = new Date('2023-09-25T06:45:12.000Z');
    fs.utimesSync(photoPath, photoDate, photoDate);
    fs.utimesSync(notePath, noteDate, noteDate);

    await uploadSmallBatch({
      baseUrl,
      items: [
        {
          fullPath: photoPath,
          relativePath: 'album/photo.jpg',
          filename: 'photo.jpg',
          size: fs.statSync(photoPath).size,
          mtimeMs: photoDate.getTime(),
        },
        {
          fullPath: notePath,
          relativePath: 'album/nested/note.txt',
          filename: 'note.txt',
          size: fs.statSync(notePath).size,
          mtimeMs: noteDate.getTime(),
        },
      ],
    });

    const zipRes = await fetch(`${baseUrl}/api/download-folder/album`);
    assert.equal(zipRes.status, 200);

    await extractZipStream({
      stream: zipRes.body,
      outDir,
      overwrite: true,
      ensureDir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });

    const extractedPhoto = fs.statSync(path.join(outDir, 'album', 'photo.jpg'));
    const extractedNote = fs.statSync(
      path.join(outDir, 'album', 'nested', 'note.txt'),
    );

    assert.ok(
      Math.abs(extractedPhoto.mtimeMs - photoDate.getTime()) <= 2000,
      `Expected ZIP photo mtime within 2s: got ${extractedPhoto.mtimeMs}, expected ${photoDate.getTime()}`,
    );
    assert.ok(
      Math.abs(extractedNote.mtimeMs - noteDate.getTime()) <= 2000,
      `Expected ZIP note mtime within 2s: got ${extractedNote.mtimeMs}, expected ${noteDate.getTime()}`,
    );
    if (process.platform !== 'win32') {
      assert.equal(extractedNote.mode & 0o111, 0);
    }
  });

  it('ignores missing, negative, or unparseable mtime values without failing transfers', async () => {
    const form = new FormData();
    form.append('paths', JSON.stringify(['legacy.txt', 'bad-mtime.txt']));
    form.append('mtimes', JSON.stringify([-5000, 'not-a-timestamp']));
    form.append('files', new Blob(['legacy-body']), 'legacy.txt');
    form.append('files', new Blob(['bad-mtime-body']), 'bad-mtime.txt');

    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);

    const legacyForm = new FormData();
    legacyForm.append('files', new Blob(['no-mtime-header']), 'omit-mtime.txt');
    const legacyRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: legacyForm,
    });
    assert.equal(legacyRes.status, 200);
  });

  it('decodes valid DOS timestamps and rejects zero or invalid DOS dates', () => {
    assert.equal(decodeDosTimeDate(0, 0), null);
    assert.equal(decodeDosTimeDate(0x0000, (44 << 9) | (2 << 5) | 30), null);

    // 2024-06-15 10:20:30 local time -> seconds stored as 30 / 2 = 15
    const dosDate = ((2024 - 1980) << 9) | (6 << 5) | 15;
    const dosTime = (10 << 11) | (20 << 5) | 15;
    const decoded = decodeDosTimeDate(dosTime, dosDate);
    assert.ok(decoded instanceof Date);
    assert.equal(decoded.getFullYear(), 2024);
    assert.equal(decoded.getMonth(), 5);
    assert.equal(decoded.getDate(), 15);
    assert.equal(decoded.getHours(), 10);
    assert.equal(decoded.getMinutes(), 20);
    assert.equal(decoded.getSeconds(), 30);
  });

  it('ignores missing or invalid Last-Modified headers in downloadUrlToFile', async () => {
    const outDir = path.join(TEST_ROOT_DIR, 'out-invalid-header');
    fs.mkdirSync(outDir, { recursive: true });
    const destPath = path.join(outDir, 'sample.txt');

    const fakeFetch = async () =>
      new Response('hello world', {
        status: 200,
        headers: { 'Last-Modified': 'not-a-valid-http-date' },
      });

    const result = await downloadUrlToFile({
      url: 'http://127.0.0.1:1/api/files/sample.txt',
      destPath,
      fetchImpl: fakeFetch,
    });
    assert.equal(result.bytesWritten, 11);
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'hello world');
  });
});
