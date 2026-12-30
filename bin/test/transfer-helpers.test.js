'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_TRANSFER_MAX_RETRIES,
  DEFAULT_TRANSFER_RETRY_BASE_MS,
  DEFAULT_TRANSFER_RETRY_MAX_MS,
  createAbortError,
  isAbortError,
  isRetryableTransferError,
  normalizeRetryOptions,
  computeRetryDelayMs,
  sleepWithSignal,
  unlinkQuietly,
} = require('../lib/transferHelpers');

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

  describe('isAbortError', () => {
    it('detects AbortError name, ABORT_ERR code, and aborted signals', () => {
      assert.equal(isAbortError(createAbortError()), true);
      assert.equal(
        isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })),
        true,
      );
      assert.equal(
        isAbortError(Object.assign(new Error('x'), { code: 'ABORT_ERR' })),
        true,
      );
      const ac = new AbortController();
      assert.equal(isAbortError(new Error('plain'), ac.signal), false);
      ac.abort();
      assert.equal(isAbortError(new Error('plain'), ac.signal), true);
      assert.equal(isAbortError(null), false);
    });
  });

  describe('isRetryableTransferError', () => {
    it('classifies transient network, 408, 429, and 5xx errors as retryable', () => {
      assert.equal(
        isRetryableTransferError(new TypeError('fetch failed')),
        true,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        ),
        true,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('timeout'), { statusCode: 408 }),
        ),
        true,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('rate limited'), { statusCode: 429 }),
        ),
        true,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('internal error'), { statusCode: 500 }),
        ),
        true,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('unavailable'), { statusCode: 503 }),
        ),
        true,
      );
    });

    it('rejects aborts, 4xx (including 416), ECHECKSUM, filesystem errors, parallelUnsupported, and explicit non-retryable flags', () => {
      assert.equal(isRetryableTransferError(null), false);
      assert.equal(isRetryableTransferError(createAbortError()), false);

      const ac = new AbortController();
      ac.abort();
      assert.equal(
        isRetryableTransferError(new TypeError('fetch failed'), ac.signal),
        false,
      );

      for (const statusCode of [400, 401, 403, 404, 413, 416]) {
        assert.equal(
          isRetryableTransferError(
            Object.assign(new Error(`HTTP ${statusCode}`), { statusCode }),
          ),
          false,
        );
      }

      for (const code of [
        'ECHECKSUM',
        'EEXIST',
        'ENOENT',
        'EACCES',
        'ENOSPC',
      ]) {
        assert.equal(
          isRetryableTransferError(Object.assign(new Error(code), { code })),
          false,
        );
      }

      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('unsupported'), {
            statusCode: 501,
            parallelUnsupported: true,
          }),
        ),
        false,
      );
      assert.equal(
        isRetryableTransferError(
          Object.assign(new Error('bad range'), { retryable: false }),
        ),
        false,
      );
    });
  });

  describe('normalizeRetryOptions and computeRetryDelayMs', () => {
    it('exports expected defaults and normalizes zero and negative bounds', () => {
      assert.equal(DEFAULT_TRANSFER_MAX_RETRIES, 3);
      assert.equal(DEFAULT_TRANSFER_RETRY_BASE_MS, 250);
      assert.equal(DEFAULT_TRANSFER_RETRY_MAX_MS, 5000);

      assert.deepEqual(normalizeRetryOptions(), {
        maxRetries: 3,
        retryBaseMs: 250,
        retryMaxMs: 5000,
      });
      assert.deepEqual(
        normalizeRetryOptions({
          maxRetries: 0,
          retryBaseMs: 0,
          retryMaxMs: 10,
        }),
        {
          maxRetries: 0,
          retryBaseMs: 0,
          retryMaxMs: 10,
        },
      );
      assert.deepEqual(
        normalizeRetryOptions({
          maxRetries: -2,
          retryBaseMs: 100,
          retryMaxMs: 50,
        }),
        {
          maxRetries: 0,
          retryBaseMs: 100,
          retryMaxMs: 100,
        },
      );
    });

    it('computes exponential backoff with Retry-After override and max cap', () => {
      assert.equal(computeRetryDelayMs(0), 250);
      assert.equal(computeRetryDelayMs(1), 500);
      assert.equal(computeRetryDelayMs(2), 1000);
      assert.equal(computeRetryDelayMs(10), 5000);

      assert.equal(
        computeRetryDelayMs(
          0,
          { retryAfterMs: 1200 },
          { retryBaseMs: 100, retryMaxMs: 2000 },
        ),
        1200,
      );
      assert.equal(
        computeRetryDelayMs(
          0,
          { retryAfterMs: 9000 },
          { retryBaseMs: 100, retryMaxMs: 2000 },
        ),
        2000,
      );
      assert.equal(
        computeRetryDelayMs(
          2,
          { retryAfterMs: 50 },
          { retryBaseMs: 100, retryMaxMs: 2000 },
        ),
        400,
      );
    });
  });

  describe('sleepWithSignal', () => {
    it('resolves immediately for 0ms and resolves after delay without abort', async () => {
      await assert.doesNotReject(() => sleepWithSignal(0));
      const start = Date.now();
      await sleepWithSignal(15);
      assert.ok(Date.now() - start >= 10);
    });

    it('rejects immediately if signal is already aborted and cancels timer on abort', async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        () => sleepWithSignal(500, preAborted.signal, 'Download cancelled.'),
        (err) =>
          err.name === 'AbortError' &&
          err.code === 'ABORT_ERR' &&
          err.message === 'Download cancelled.',
      );

      const ac = new AbortController();
      const start = Date.now();
      const sleepPromise = sleepWithSignal(
        5000,
        ac.signal,
        'Upload cancelled.',
      );
      setTimeout(() => ac.abort(), 15);
      await assert.rejects(
        () => sleepPromise,
        (err) =>
          err.name === 'AbortError' &&
          err.code === 'ABORT_ERR' &&
          err.message === 'Upload cancelled.',
      );
      assert.ok(Date.now() - start < 1000);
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
