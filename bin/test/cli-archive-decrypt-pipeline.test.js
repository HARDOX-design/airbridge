'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-archive-pipeline-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  ABENC_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  PBKDF2_ITERATIONS,
} = require('../lib/e2ee');
const { computeCrc32, extractZipStream } = require('../lib/zipExtract');
const {
  downloadArchiveToDir,
  downloadFolderViaManifest,
  downloadTargets,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
} = require('../lib/receive');

const { app, stateStore, BOOT_HOST_SECRET } = require('../../server/index');
const {
  clearShareLinks,
  listShareLinks,
} = require('../../server/security/shareLinks');
const {
  resetShareLinkRateLimiters,
} = require('../../server/routes/shareLinks');
const { resetPinAttempts } = require('../../server/security/deviceRegistry');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function craftAbenc1Buffer(
  name,
  bodyBytes,
  passphrase,
  mimeType = 'application/octet-stream',
) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([ABENC_MAGIC, salt, iv]);
  const key = crypto.pbkdf2Sync(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    32,
    'sha256',
  );
  const metaBuf = Buffer.from(JSON.stringify({ name, mimeType }), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(metaBuf.length, 0);
  const plaintext = Buffer.concat([lenBuf, metaBuf, Buffer.from(bodyBytes)]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, enc, tag]);
}

/**
 * Builds an uncompressed (STORE) ZIP buffer and also returns individual entry chunks
 * so tests can drip entries over time to observe streaming overlap and cancellation.
 */
function buildStoredZipParts(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data);
    const crc = computeCrc32(dataBuf, 0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const entryChunk = Buffer.concat([lfh, nameBuf, dataBuf]);
    localParts.push(entryChunk);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([cdh, nameBuf]));
    offset += entryChunk.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const trailer = Buffer.concat([centralDir, eocd]);
  return {
    entryChunks: localParts,
    trailer,
    fullBuffer: Buffer.concat([...localParts, trailer]),
  };
}

function listAllFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

async function withLiveServer(fn) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function createHostShareLink(baseUrl, body) {
  const res = await fetch(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-airbridge-host-token': BOOT_HOST_SECRET,
    },
    body: JSON.stringify(body),
  });
  const payload = await res.json();
  assert.equal(res.status, 201);
  const created = listShareLinks({ isHost: true }).find(
    (link) => link.id === payload.id,
  );
  assert.ok(created);
  return { id: created.id, token: created.token };
}

describe('extractZipStream async onEntry backpressure', () => {
  it('awaits async onEntry before extracting subsequent entries and propagates errors', async () => {
    const { fullBuffer } = buildStoredZipParts([
      { name: 'a.txt', data: 'alpha' },
      { name: 'b.txt', data: 'beta' },
      { name: 'c.txt', data: 'gamma' },
    ]);

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-bp-'));
    const events = [];

    const extracted = await extractZipStream({
      stream: Readable.from([fullBuffer]),
      outDir,
      overwrite: true,
      ensureDir: (d) => fs.promises.mkdir(d, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
      onEntry: async (entry) => {
        events.push(`start:${entry.remotePath}`);
        await new Promise((r) => setTimeout(r, 15));
        events.push(`end:${entry.remotePath}`);
      },
    });

    assert.equal(extracted.length, 3);
    assert.deepEqual(events, [
      'start:a.txt',
      'end:a.txt',
      'start:b.txt',
      'end:b.txt',
      'start:c.txt',
      'end:c.txt',
    ]);

    // Rejecting inside async onEntry stops extraction immediately
    const outErrDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-bp-err-'));
    const seen = [];
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([fullBuffer]),
          outDir: outErrDir,
          overwrite: true,
          ensureDir: (d) => fs.promises.mkdir(d, { recursive: true }),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
          onEntry: async (entry) => {
            seen.push(entry.remotePath);
            if (entry.remotePath === 'a.txt') {
              throw new Error('stop-after-first');
            }
          },
        }),
      /stop-after-first/,
    );
    assert.deepEqual(seen, ['a.txt']);
    assert.equal(fs.existsSync(path.join(outErrDir, 'b.txt')), false);
  });
});

describe('downloadArchiveToDir pipelined decryption & backpressure', () => {
  it('preserves exact archive entry ordering & metadata for mixed plaintext and .abenc entries', async () => {
    const passphrase = 'order-test-passphrase';
    const items = [
      { name: '01-plain.txt', plaintext: Buffer.from('plain-one'), enc: false },
      {
        name: '02-secret.txt',
        plaintext: Buffer.from('secret-two'),
        enc: true,
      },
      {
        name: 'sub/03-secret.bin',
        plaintext: crypto.randomBytes(8 * 1024),
        enc: true,
      },
      {
        name: 'sub/04-plain.txt',
        plaintext: Buffer.from('plain-four'),
        enc: false,
      },
      {
        name: '05-secret.txt',
        plaintext: Buffer.from('secret-five'),
        enc: true,
      },
    ];

    const zipEntries = items.map((item) =>
      item.enc
        ? {
            name: `${item.name}.abenc`,
            data: craftAbenc1Buffer(
              path.posix.basename(item.name),
              item.plaintext,
              passphrase,
            ),
          }
        : { name: item.name, data: item.plaintext },
    );
    const { fullBuffer } = buildStoredZipParts(zipEntries);

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'pipe-order-'));
    const results = await downloadArchiveToDir({
      url: 'https://127.0.0.1/mock.zip',
      outDir,
      overwrite: true,
      getPassphrase: async () => passphrase,
      eagerPassphrase: true,
      decryptConcurrency: 3,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/zip' }),
        body: Readable.from([fullBuffer]),
      }),
    });

    assert.deepEqual(
      results.map((r) => ({
        remotePath: r.remotePath,
        size: r.size,
        decrypted: r.decrypted,
      })),
      items.map((item) => ({
        remotePath: item.name,
        size: item.plaintext.length,
        decrypted: item.enc ? true : undefined,
      })),
    );

    for (const item of items) {
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, item.name)),
        item.plaintext,
      );
      if (item.enc) {
        assert.equal(
          fs.existsSync(path.join(outDir, `${item.name}.abenc`)),
          false,
        );
      }
    }
  });

  it('bounds pending .abenc files on disk via maxPendingDecryptions backpressure', async () => {
    const passphrase = 'bp-bound-passphrase';
    const fileCount = 6;
    const zipEntries = [];
    for (let i = 0; i < fileCount; i += 1) {
      const name = `item-${i}.txt`;
      const data = Buffer.from(`payload-${i}`);
      zipEntries.push({
        name: `${name}.abenc`,
        data: craftAbenc1Buffer(name, data, passphrase),
      });
    }
    const { fullBuffer } = buildStoredZipParts(zipEntries);

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'pipe-bp-'));
    const maxPendingDecryptions = 2;
    let peakAbencOnDisk = 0;

    // Poll disk count on each progress tick (every extracted entry)
    const progress = {
      addTotalBytes() {},
      addBytes() {},
      incrementFiles() {
        const abencCount = listAllFilesRecursive(outDir).filter((f) =>
          f.endsWith('.abenc'),
        ).length;
        if (abencCount > peakAbencOnDisk) {
          peakAbencOnDisk = abencCount;
        }
      },
    };

    const results = await downloadArchiveToDir({
      url: 'https://127.0.0.1/bp.zip',
      outDir,
      overwrite: true,
      progress,
      getPassphrase: async () => passphrase,
      eagerPassphrase: true,
      decryptConcurrency: 1,
      maxPendingDecryptions,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/zip' }),
        body: Readable.from([fullBuffer]),
      }),
    });

    assert.equal(results.length, fileCount);
    assert.ok(
      peakAbencOnDisk <= maxPendingDecryptions,
      `Expected peak .abenc files on disk (${peakAbencOnDisk}) <= maxPendingDecryptions (${maxPendingDecryptions})`,
    );
    assert.equal(
      listAllFilesRecursive(outDir).filter((f) => f.endsWith('.abenc')).length,
      0,
    );
  });

  it('resolves passphrase eagerly before fetch when configured and defers when prompting is deferred', async () => {
    const passphrase = 'eager-defer-passphrase';
    const encZip = buildStoredZipParts([
      {
        name: 'doc.txt.abenc',
        data: craftAbenc1Buffer('doc.txt', Buffer.from('hello'), passphrase),
      },
    ]).fullBuffer;
    const plainZip = buildStoredZipParts([
      { name: 'plain.txt', data: Buffer.from('world') },
    ]).fullBuffer;

    // 1. Eager passphrase (eagerPassphrase: true) resolves BEFORE fetchImpl is called
    const eagerOrder = [];
    const outEager = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'eager-'));
    await downloadArchiveToDir({
      url: 'https://127.0.0.1/eager.zip',
      outDir: outEager,
      overwrite: true,
      eagerPassphrase: true,
      getPassphrase: async () => {
        eagerOrder.push('passphrase');
        return passphrase;
      },
      fetchImpl: async () => {
        eagerOrder.push('fetch');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/zip' }),
          body: Readable.from([encZip]),
        };
      },
    });
    assert.deepEqual(eagerOrder, ['passphrase', 'fetch']);

    // 2. Deferred passphrase resolves AFTER fetchImpl on first encrypted entry
    const deferOrder = [];
    const outDefer = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'defer-'));
    await downloadArchiveToDir({
      url: 'https://127.0.0.1/defer.zip',
      outDir: outDefer,
      overwrite: true,
      eagerPassphrase: false,
      decrypt: false,
      getPassphrase: async () => {
        deferOrder.push('passphrase');
        return passphrase;
      },
      fetchImpl: async () => {
        deferOrder.push('fetch');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/zip' }),
          body: Readable.from([encZip]),
        };
      },
    });
    assert.deepEqual(deferOrder, ['fetch', 'passphrase']);

    // 3. Deferred passphrase is NEVER called for plaintext-only archives
    let plainPromptCalls = 0;
    const outPlain = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'plain-'));
    const plainRes = await downloadArchiveToDir({
      url: 'https://127.0.0.1/plain.zip',
      outDir: outPlain,
      overwrite: true,
      eagerPassphrase: false,
      decrypt: false,
      getPassphrase: async () => {
        plainPromptCalls += 1;
        return passphrase;
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/zip' }),
        body: Readable.from([plainZip]),
      }),
    });
    assert.equal(plainPromptCalls, 0);
    assert.equal(plainRes.length, 1);
    assert.equal(plainRes[0].remotePath, 'plain.txt');
  });

  it('cancels in-flight HTTP archive stream and cleans up temp files on wrong passphrase', async () => {
    const realPassphrase = 'correct-passphrase';
    const parts = buildStoredZipParts([
      {
        name: 'first.txt.abenc',
        data: craftAbenc1Buffer(
          'first.txt',
          Buffer.from('first-secret'),
          realPassphrase,
        ),
      },
      {
        name: 'second.txt.abenc',
        data: craftAbenc1Buffer(
          'second.txt',
          Buffer.from('second-secret'),
          realPassphrase,
        ),
      },
      {
        name: 'third.txt.abenc',
        data: craftAbenc1Buffer(
          'third.txt',
          Buffer.from('third-secret'),
          realPassphrase,
        ),
      },
    ]);

    let chunksSent = 0;
    let streamCancelled = false;
    let fetchSignalAborted = false;

    const webStream = new ReadableStream({
      async pull(controller) {
        if (chunksSent === 0) {
          chunksSent += 1;
          controller.enqueue(parts.entryChunks[0]);
          return;
        }
        // Delay subsequent entries long enough for entry #1 decryption to fail
        await new Promise((r) => setTimeout(r, 1500));
        if (streamCancelled) return;
        if (chunksSent < parts.entryChunks.length) {
          const idx = chunksSent;
          chunksSent += 1;
          controller.enqueue(parts.entryChunks[idx]);
          return;
        }
        controller.enqueue(parts.trailer);
        controller.close();
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'wrong-pass-'));
    await assert.rejects(
      () =>
        downloadArchiveToDir({
          url: 'https://127.0.0.1/slow.zip',
          outDir,
          overwrite: true,
          getPassphrase: async () => 'wrong-passphrase',
          eagerPassphrase: true,
          decryptConcurrency: 2,
          fetchImpl: async (_url, init) => {
            if (init && init.signal) {
              init.signal.addEventListener('abort', () => {
                fetchSignalAborted = true;
              });
            }
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'application/zip' }),
              body: webStream,
            };
          },
        }),
      /Incorrect passphrase or tampered encrypted file/,
    );

    assert.equal(chunksSent, 1, 'Should cancel stream before sending entry #2');
    assert.equal(
      streamCancelled || fetchSignalAborted,
      true,
      'Expected archive stream to be cancelled or fetch signal aborted',
    );
    assert.deepEqual(
      listAllFilesRecursive(outDir),
      [],
      'Expected no leftover .abenc or .tmp files after wrong passphrase',
    );
  });

  it('cancels archive stream and cleans up on external AbortSignal', async () => {
    const passphrase = 'abort-passphrase';
    const parts = buildStoredZipParts([
      {
        name: 'one.txt.abenc',
        data: craftAbenc1Buffer('one.txt', Buffer.from('one'), passphrase),
      },
      {
        name: 'two.txt.abenc',
        data: craftAbenc1Buffer('two.txt', Buffer.from('two'), passphrase),
      },
    ]);

    const controller = new AbortController();
    let streamCancelled = false;
    let pullCount = 0;

    const webStream = new ReadableStream({
      async pull(ctrl) {
        pullCount += 1;
        if (pullCount === 1) {
          ctrl.enqueue(parts.entryChunks[0]);
          // Abort shortly after first entry is emitted
          setTimeout(() => controller.abort(), 30);
          return;
        }
        await new Promise((r) => setTimeout(r, 2000));
        if (!streamCancelled) {
          ctrl.enqueue(parts.entryChunks[1]);
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abort-sig-'));
    await assert.rejects(
      () =>
        downloadArchiveToDir({
          url: 'https://127.0.0.1/abort.zip',
          outDir,
          overwrite: true,
          getPassphrase: async () => passphrase,
          eagerPassphrase: true,
          signal: controller.signal,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/zip' }),
            body: webStream,
          }),
        }),
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
    );

    assert.equal(streamCancelled, true);
    const leftover = listAllFilesRecursive(outDir).filter(
      (f) => f.endsWith('.abenc') || f.endsWith('.tmp'),
    );
    assert.deepEqual(leftover, []);
  });
});

describe('Live server E2E: pipelined archive decryption across share links, folders, manifest fallback, and --all', () => {
  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    resetPinAttempts('127.0.0.1');
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = false;
    state.officeSecurity.pin = '';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  it('decrypts encrypted folder archives, manifest fallbacks, share-link bundles, and --all while preserving flags', async () => {
    await withLiveServer(async (baseUrl) => {
      const passphrase = 'e2e-pipeline-passphrase';
      const folderDir = path.join(UPLOADS_DIR, 'vault-folder');
      fs.mkdirSync(path.join(folderDir, 'nested'), { recursive: true });

      const expected = {
        'a.txt': Buffer.from('alpha-secret'),
        'b.txt': Buffer.from('beta-plain'),
        'nested/c.txt': Buffer.from('gamma-secret'),
        'nested/d.txt': Buffer.from('delta-secret'),
      };

      fs.writeFileSync(
        path.join(folderDir, 'a.txt.abenc'),
        craftAbenc1Buffer('a.txt', expected['a.txt'], passphrase),
      );
      fs.writeFileSync(path.join(folderDir, 'b.txt'), expected['b.txt']);
      fs.writeFileSync(
        path.join(folderDir, 'nested/c.txt.abenc'),
        craftAbenc1Buffer('c.txt', expected['nested/c.txt'], passphrase),
      );
      fs.writeFileSync(
        path.join(folderDir, 'nested/d.txt.abenc'),
        craftAbenc1Buffer('d.txt', expected['nested/d.txt'], passphrase),
      );

      // 1. Folder via streaming archive
      const outFolderArchive = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-folder-arch-'),
      );
      const resFolderArchive = await downloadTargets({
        baseUrl,
        targets: ['vault-folder'],
        outDir: outFolderArchive,
        passphrase,
      });
      assert.equal(resFolderArchive.files.length, 4);
      for (const [rel, buf] of Object.entries(expected)) {
        assert.deepEqual(
          fs.readFileSync(path.join(outFolderArchive, 'vault-folder', rel)),
          buf,
        );
      }

      // 2. Folder via manifest fallback (archiveStream: false)
      const outFolderManifest = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-folder-manifest-'),
      );
      const resFolderManifest = await downloadTargets({
        baseUrl,
        targets: ['vault-folder'],
        outDir: outFolderManifest,
        archiveStream: false,
        passphrase,
      });
      assert.equal(resFolderManifest.files.length, 4);
      for (const [rel, buf] of Object.entries(expected)) {
        assert.deepEqual(
          fs.readFileSync(path.join(outFolderManifest, 'vault-folder', rel)),
          buf,
        );
      }

      // 3. --all via streaming archive
      const outAll = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-all-'));
      const resAll = await downloadTargets({
        baseUrl,
        all: true,
        outDir: outAll,
        passphrase,
      });
      assert.equal(resAll.files.length, 4);
      for (const [rel, buf] of Object.entries(expected)) {
        assert.deepEqual(
          fs.readFileSync(path.join(outAll, 'vault-folder', rel)),
          buf,
        );
      }

      // 4. Share-link encrypted folder bundle
      const shareLink = await createHostShareLink(baseUrl, {
        path: 'vault-folder',
        expiresIn: '1h',
        requirePin: false,
        autoAccept: true,
      });
      const outShare = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-share-'));
      const resShare = await downloadTargets({
        targets: [`${baseUrl}/s/${shareLink.token}`],
        outDir: outShare,
        passphrase,
      });
      assert.equal(resShare.files.length, 4);
      for (const [rel, buf] of Object.entries(expected)) {
        assert.deepEqual(
          fs.readFileSync(path.join(outShare, 'vault-folder', rel)),
          buf,
        );
      }

      // 5. --keep-encrypted preserves raw .abenc files without prompting
      const outKeep = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-keep-'));
      const resKeep = await downloadTargets({
        baseUrl,
        targets: ['vault-folder'],
        outDir: outKeep,
        keepEncrypted: true,
        promptPassphrase: async () => {
          throw new Error('Should not prompt when --keep-encrypted is set');
        },
      });
      assert.equal(resKeep.files.length, 4);
      assert.equal(
        fs.existsSync(path.join(outKeep, 'vault-folder/a.txt.abenc')),
        true,
      );

      // 6. --resume on folder containing .abenc fails with RESUME_DECRYPT_ERROR_MESSAGE
      const outResume = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-resume-'));
      await assert.rejects(
        () =>
          downloadTargets({
            baseUrl,
            targets: ['vault-folder'],
            outDir: outResume,
            resume: true,
          }),
        /Cannot combine --resume with decryption/,
      );

      // 7. downloadFolderViaManifest direct call with wrong passphrase fails fast and cleans temp files
      const outManifestWrong = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-manifest-wrong-'),
      );
      await assert.rejects(
        () =>
          downloadFolderViaManifest({
            baseUrl,
            remotePath: 'vault-folder',
            outDir: outManifestWrong,
            getPassphrase: async () => 'wrong-manifest-pass',
            eagerPassphrase: true,
          }),
        /Incorrect passphrase or tampered encrypted file/,
      );
      const leftoverTmp = listAllFilesRecursive(outManifestWrong).filter(
        (f) => f.endsWith('.abenc') || f.endsWith('.tmp'),
      );
      assert.deepEqual(leftoverTmp, []);
    });
  });
});
