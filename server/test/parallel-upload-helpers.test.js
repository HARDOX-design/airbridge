const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  TRANSFER_FORBIDDEN_ERROR,
  resolveOwnedParallelTransfer,
  assertTransferOwner,
  cleanupBatchUploadFiles,
} = require('../lib/parallelUploadHelpers');

const validateStrictFileId = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^[a-zA-Z0-9_-]{4,128}$/.test(trimmed) ? trimmed : null;
};

const isTransferOwner = (record, req) =>
  Boolean(record && req && record.owner === req.clientId);

describe('parallelUploadHelpers', () => {
  describe('TRANSFER_FORBIDDEN_ERROR', () => {
    it('exports the exact forbidden error message', () => {
      assert.equal(
        TRANSFER_FORBIDDEN_ERROR,
        'Forbidden: transfer belongs to another client',
      );
    });
  });

  describe('resolveOwnedParallelTransfer', () => {
    it('returns 400 for invalid fileId without querying maps', () => {
      let queried = false;
      const fakeMap = {
        get() {
          queried = true;
          return undefined;
        },
      };

      const result = resolveOwnedParallelTransfer({
        rawFileId: '../bad',
        req: { clientId: 'alice' },
        activeTransfers: fakeMap,
        inflightTransferInits: fakeMap,
        completedTransfers: fakeMap,
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 400,
        error: 'Invalid fileId format',
      });
      assert.equal(queried, false);
    });

    it('returns 403 when active transfer belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', { owner: 'bob' }]]),
        inflightTransferInits: new Map(),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns 403 when pendingInit belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map([['transfer_1234', { owner: 'bob' }]]),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns 403 when completed transfer belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map(),
        completedTransfers: new Map([['transfer_1234', { owner: 'bob' }]]),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('stops at first owned match when stopAtFirst is true without querying later maps', () => {
      const activeRecord = { owner: 'alice', id: 'active' };
      let pendingQueried = false;
      let completedQueried = false;

      const result = resolveOwnedParallelTransfer({
        rawFileId: '  transfer_1234  ',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', activeRecord]]),
        inflightTransferInits: {
          get() {
            pendingQueried = true;
            return { owner: 'bob' };
          },
        },
        completedTransfers: {
          get() {
            completedQueried = true;
            return { owner: 'bob' };
          },
        },
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: activeRecord,
        pendingInit: null,
        completed: null,
      });
      assert.equal(pendingQueried, false);
      assert.equal(completedQueried, false);
    });

    it('stops at pendingInit when stopAtFirst is true and active is absent', () => {
      const pendingRecord = { owner: 'alice', id: 'pending' };
      let completedQueried = false;

      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map([['transfer_1234', pendingRecord]]),
        completedTransfers: {
          get() {
            completedQueried = true;
            return { owner: 'bob' };
          },
        },
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: null,
        pendingInit: pendingRecord,
        completed: null,
      });
      assert.equal(completedQueried, false);
    });

    it('checks all three maps when stopAtFirst is false and rejects later map ownership mismatch', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', { owner: 'alice' }]]),
        inflightTransferInits: new Map([['transfer_1234', { owner: 'bob' }]]),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: false,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns all owned records across maps when stopAtFirst is false', () => {
      const activeRecord = { owner: 'alice', stage: 'active' };
      const pendingRecord = { owner: 'alice', stage: 'pending' };
      const completedRecord = { owner: 'alice', stage: 'completed' };

      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', activeRecord]]),
        inflightTransferInits: new Map([['transfer_1234', pendingRecord]]),
        completedTransfers: new Map([['transfer_1234', completedRecord]]),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: activeRecord,
        pendingInit: pendingRecord,
        completed: completedRecord,
      });
    });

    it('returns ok with null entries when transfer does not exist in any map', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_9999',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map(),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_9999',
        active: null,
        pendingInit: null,
        completed: null,
      });
    });
  });

  describe('assertTransferOwner', () => {
    const createHttpError = (httpStatus, message) =>
      Object.assign(new Error(message), { httpStatus });

    it('does not throw when caller owns the transfer record', () => {
      assert.doesNotThrow(() => {
        assertTransferOwner(
          { owner: 'alice' },
          { clientId: 'alice' },
          isTransferOwner,
          createHttpError,
        );
      });
    });

    it('throws 403 HTTP error with TRANSFER_FORBIDDEN_ERROR when caller does not own the record', () => {
      assert.throws(
        () => {
          assertTransferOwner(
            { owner: 'bob' },
            { clientId: 'alice' },
            isTransferOwner,
            createHttpError,
          );
        },
        (err) => {
          assert.equal(err.httpStatus, 403);
          assert.equal(err.message, TRANSFER_FORBIDDEN_ERROR);
          return true;
        },
      );
    });
  });

  describe('cleanupBatchUploadFiles', () => {
    it('enforces path containment for skipped vs non-skipped files and respects uploadsRoot overrides', async () => {
      const baseDir = path.resolve('/tmp/airbridge-cleanup-unit');
      const activeUploadsDir = path.join(baseDir, 'uploads');
      const altUploadsDir = path.join(baseDir, 'alt-uploads');
      const safeChunksDir = path.join(baseDir, 'chunks');
      const siblingPrefixDir = path.join(baseDir, 'uploads-evil');

      const unlinked = [];
      const fsPromises = {
        async unlink(targetPath) {
          unlinked.push(targetPath);
        },
      };

      const validUploadPath = path.join(activeUploadsDir, 'nested', 'good.txt');
      const escapedUploadPath = path.join(siblingPrefixDir, 'escape.txt');
      const overrideUploadPath = path.join(altUploadsDir, 'custom.txt');
      const skippedInChunksPath = path.join(safeChunksDir, 'skip-temp.tmp');
      const skippedInUploadsPath = path.join(
        activeUploadsDir,
        'existing-keep.txt',
      );
      const skippedOutsideChunksPath = path.join(
        baseDir,
        'chunks-evil',
        'outside.tmp',
      );

      const metaMap = new Map([
        [path.resolve(overrideUploadPath), { uploadsRoot: altUploadsDir }],
        ['skip-in-chunks.tmp', { skipped: true }],
        ['skip-in-uploads.txt', { skipped: true }],
        ['skip-outside-chunks.tmp', { skipped: true }],
      ]);

      await cleanupBatchUploadFiles(
        [
          null,
          { filename: 'no-path.txt' },
          { filename: 'good.txt', path: validUploadPath },
          { filename: 'escape.txt', path: escapedUploadPath },
          { filename: 'custom.txt', path: overrideUploadPath },
          { filename: 'skip-in-chunks.tmp', path: skippedInChunksPath },
          { filename: 'skip-in-uploads.txt', path: skippedInUploadsPath },
          {
            filename: 'skip-outside-chunks.tmp',
            path: skippedOutsideChunksPath,
          },
        ],
        {
          metaMap,
          activeUploadsDir,
          safeChunksDir,
          fsPromises,
        },
      );

      assert.deepEqual(
        unlinked.sort(),
        [
          path.resolve(validUploadPath),
          path.resolve(overrideUploadPath),
          path.resolve(skippedInChunksPath),
        ].sort(),
      );
    });

    it('unlinks real temporary files on disk and swallows unlink errors', async () => {
      const tmpRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'airbridge-batch-cleanup-'),
      );
      const uploadsDir = path.join(tmpRoot, 'uploads');
      const chunksDir = path.join(tmpRoot, 'chunks');
      const outsideDir = path.join(tmpRoot, 'outside');
      await Promise.all([
        fs.promises.mkdir(uploadsDir, { recursive: true }),
        fs.promises.mkdir(chunksDir, { recursive: true }),
        fs.promises.mkdir(outsideDir, { recursive: true }),
      ]);

      const uploadedFile = path.join(uploadsDir, 'temp.txt');
      const skippedChunkFile = path.join(chunksDir, 'skipped.tmp');
      const preservedExistingFile = path.join(uploadsDir, 'existing.txt');
      const outsideFile = path.join(outsideDir, 'keep.txt');
      const missingFile = path.join(uploadsDir, 'already-gone.txt');

      await Promise.all([
        fs.promises.writeFile(uploadedFile, 'data'),
        fs.promises.writeFile(skippedChunkFile, 'tmp'),
        fs.promises.writeFile(preservedExistingFile, 'original'),
        fs.promises.writeFile(outsideFile, 'outside'),
      ]);

      const metaMap = new Map([
        ['skipped.tmp', { skipped: true }],
        ['existing.txt', { skipped: true }],
      ]);

      try {
        await cleanupBatchUploadFiles(
          [
            { filename: 'temp.txt', path: uploadedFile },
            { filename: 'skipped.tmp', path: skippedChunkFile },
            { filename: 'existing.txt', path: preservedExistingFile },
            { filename: 'keep.txt', path: outsideFile },
            { filename: 'already-gone.txt', path: missingFile },
          ],
          {
            metaMap,
            activeUploadsDir: uploadsDir,
            safeChunksDir: chunksDir,
          },
        );

        assert.equal(fs.existsSync(uploadedFile), false);
        assert.equal(fs.existsSync(skippedChunkFile), false);
        assert.equal(fs.existsSync(preservedExistingFile), true);
        assert.equal(fs.existsSync(outsideFile), true);
      } finally {
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
