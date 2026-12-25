'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAbortError, unlinkQuietly } = require('../lib/transferHelpers');

describe('transferHelpers', () => {
  describe('createAbortError', () => {
    it('returns an Error with default message, AbortError name, and ABORT_ERR code', () => {
      const err = createAbortError();
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'The operation was aborted.');
      assert.equal(err.name, 'AbortError');
      assert.equal(err.code, 'ABORT_ERR');
    });

    it('preserves a custom message along with AbortError name and ABORT_ERR code', () => {
      const err = createAbortError('Download cancelled.');
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Download cancelled.');
      assert.equal(err.name, 'AbortError');
      assert.equal(err.code, 'ABORT_ERR');
    });
  });

  describe('unlinkQuietly', () => {
    it('removes an existing file', async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'ab-transfer-helpers-'),
      );
      const tmpFile = path.join(tmpDir, 'temp.bin');
      fs.writeFileSync(tmpFile, 'hello');

      try {
        assert.equal(fs.existsSync(tmpFile), true);
        await unlinkQuietly(tmpFile);
        assert.equal(fs.existsSync(tmpFile), false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('ignores missing paths without throwing', async () => {
      const missingPath = path.join(
        os.tmpdir(),
        `ab-transfer-helpers-missing-${process.pid}-${Date.now()}.tmp`,
      );
      await assert.doesNotReject(() => unlinkQuietly(missingPath));
    });

    it('returns early on falsy paths without throwing', async () => {
      await assert.doesNotReject(() => unlinkQuietly(null));
      await assert.doesNotReject(() => unlinkQuietly(undefined));
      await assert.doesNotReject(() => unlinkQuietly(''));
    });
  });
});
