'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
} = require('../lib/httpHelpers');
const {
  pushClipboardText,
  fetchClipboardHistory,
} = require('../lib/clipboard');
const { createShareLinkForUpload } = require('../lib/qr');
const { stageLocalPaths } = require('../lib/stage');
const { uploadFileParallel, uploadSmallBatch } = require('../lib/upload');

describe('httpHelpers', () => {
  describe('buildAuthHeaders', () => {
    it('omits X-AirBridge-Pin when pin is falsy and returns a shallow copy', () => {
      const extra = { Accept: 'application/json' };
      const headersNull = buildAuthHeaders(null, extra);
      const headersEmpty = buildAuthHeaders('', extra);
      const headersUndef = buildAuthHeaders(undefined);

      assert.deepEqual(headersNull, { Accept: 'application/json' });
      assert.notEqual(headersNull, extra);
      assert.equal('X-AirBridge-Pin' in headersNull, false);
      assert.deepEqual(headersEmpty, { Accept: 'application/json' });
      assert.deepEqual(headersUndef, {});
    });

    it('sets X-AirBridge-Pin when pin is truthy without mutating extraHeaders', () => {
      const extra = { 'Content-Type': 'application/json' };
      const headers = buildAuthHeaders('123456', extra);

      assert.deepEqual(headers, {
        'Content-Type': 'application/json',
        'X-AirBridge-Pin': '123456',
      });
      assert.deepEqual(extra, { 'Content-Type': 'application/json' });
    });
  });

  describe('parseErrorResponse', () => {
    it('extracts JSON error payloads when content-type is application/json', async () => {
      const response = new Response(JSON.stringify({ error: 'Invalid PIN' }), {
        status: 401,
        headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
      });

      const err = await parseErrorResponse(response, 'Request failed');
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Invalid PIN');
      assert.equal(err.statusCode, 401);
    });

    it('extracts JSON error payloads from text when content-type is non-JSON', async () => {
      const response = new Response(
        JSON.stringify({ error: 'Rate limit exceeded' }),
        {
          status: 429,
          headers: { 'Content-Type': 'text/plain' },
        },
      );

      const err = await parseErrorResponse(response, 'Request failed');
      assert.equal(err.message, 'Rate limit exceeded');
      assert.equal(err.statusCode, 429);
    });

    it('falls back to trimmed plain-text bodies truncated to 200 characters', async () => {
      const longBody = `   ${'E'.repeat(250)}   `;
      const response = new Response(longBody, {
        status: 502,
        headers: { 'Content-Type': 'text/plain' },
      });

      const err = await parseErrorResponse(response, 'Proxy failed');
      assert.equal(err.message.length, 200);
      assert.equal(err.message, 'E'.repeat(200));
      assert.equal(err.statusCode, 502);
    });

    it('uses fallbackMessage with HTTP status when error body is empty or whitespace-only', async () => {
      const emptyRes = new Response('', {
        status: 500,
        headers: { 'Content-Type': 'text/plain' },
      });
      const wsRes = new Response('   \n\t  ', {
        status: 503,
        headers: { 'Content-Type': 'text/html' },
      });

      const errEmpty = await parseErrorResponse(emptyRes, 'Upload failed');
      assert.equal(errEmpty.message, 'Upload failed (HTTP 500)');
      assert.equal(errEmpty.statusCode, 500);

      const errWs = await parseErrorResponse(wsRes, 'Upload failed');
      assert.equal(errWs.message, 'Upload failed (HTTP 503)');
      assert.equal(errWs.statusCode, 503);
    });

    it('handles minimal response mocks missing headers or text methods', async () => {
      const jsonOnlyMock = {
        ok: false,
        status: 403,
        json: async () => ({ error: 'Forbidden mock' }),
      };
      const err1 = await parseErrorResponse(jsonOnlyMock, 'Mock failed');
      assert.equal(err1.message, 'Forbidden mock');
      assert.equal(err1.statusCode, 403);

      const bareMock = { ok: false, status: 504 };
      const err2 = await parseErrorResponse(bareMock, 'Gateway timeout');
      assert.equal(err2.message, 'Gateway timeout (HTTP 504)');
      assert.equal(err2.statusCode, 504);
    });
  });

  describe('parseJsonResponse', () => {
    it('returns parsed JSON on ok responses and null on empty or non-JSON success bodies', async () => {
      const jsonRes = new Response(JSON.stringify({ ok: true, count: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      assert.deepEqual(await parseJsonResponse(jsonRes, 'Failed'), {
        ok: true,
        count: 2,
      });

      const emptyRes = new Response('', { status: 200 });
      assert.equal(await parseJsonResponse(emptyRes, 'Failed'), null);

      const plainRes = new Response('OK', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
      assert.equal(await parseJsonResponse(plainRes, 'Failed'), null);
    });

    it('delegates non-ok responses to parseErrorResponse including plain-text fallback', async () => {
      const response = new Response('  502 Bad Gateway from nginx  ', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });

      await assert.rejects(
        () => parseJsonResponse(response, 'Sync failed'),
        (err) =>
          err instanceof Error &&
          err.message === '502 Bad Gateway from nginx' &&
          err.statusCode === 502,
      );
    });
  });

  describe('caller integration with shared helpers', () => {
    it('surfaces plain-text proxy errors and sends PIN header in clipboard and qr modules', async () => {
      const seenHeaders = [];
      const plainErrorFetch = async (_url, init) => {
        seenHeaders.push(init.headers);
        return new Response('  Upstream proxy denied request  ', {
          status: 502,
          headers: { 'Content-Type': 'text/plain' },
        });
      };

      await assert.rejects(
        () =>
          pushClipboardText({
            baseUrl: 'http://127.0.0.1:5050',
            text: 'hello',
            pin: '9988',
            fetchImpl: plainErrorFetch,
          }),
        (err) =>
          err.message === 'Upstream proxy denied request' &&
          err.statusCode === 502,
      );

      await assert.rejects(
        () =>
          fetchClipboardHistory({
            baseUrl: 'http://127.0.0.1:5050',
            pin: '9988',
            fetchImpl: plainErrorFetch,
          }),
        (err) =>
          err.message === 'Upstream proxy denied request' &&
          err.statusCode === 502,
      );

      await assert.rejects(
        () =>
          createShareLinkForUpload({
            baseUrl: 'http://127.0.0.1:5050',
            uploadedFiles: [{ name: 'report.pdf' }],
            pin: '9988',
            fetchImpl: plainErrorFetch,
          }),
        (err) =>
          err.message === 'Upstream proxy denied request' &&
          err.statusCode === 502,
      );

      assert.equal(seenHeaders.length, 3);
      for (const h of seenHeaders) {
        assert.equal(h['X-AirBridge-Pin'], '9988');
      }
    });

    it('preserves err.excludeUnsupported in stageLocalPaths on plain-text error responses', async () => {
      await assert.rejects(
        () =>
          stageLocalPaths({
            baseUrl: 'http://127.0.0.1:5050',
            paths: ['/tmp/example'],
            hostToken: 'a'.repeat(64),
            excludePatterns: ['*.log'],
            fetchImpl: async () =>
              new Response('Unsupported excludePatterns field', {
                status: 400,
                headers: { 'Content-Type': 'text/plain' },
              }),
          }),
        (err) =>
          err.message === 'Unsupported excludePatterns field' &&
          err.statusCode === 400 &&
          err.excludeUnsupported === true,
      );

      await assert.rejects(
        () =>
          stageLocalPaths({
            baseUrl: 'http://127.0.0.1:5050',
            paths: ['/tmp/missing'],
            hostToken: 'a'.repeat(64),
            excludePatterns: ['*.log'],
            fetchImpl: async () =>
              new Response('Path not found on disk', {
                status: 400,
                headers: { 'Content-Type': 'text/plain' },
              }),
          }),
        (err) =>
          err.message === 'Path not found on disk' &&
          err.statusCode === 400 &&
          err.excludeUnsupported !== true &&
          err.stageUnsupported !== true,
      );

      await assert.rejects(
        () =>
          stageLocalPaths({
            baseUrl: 'http://127.0.0.1:5050',
            paths: ['/tmp/example'],
            hostToken: 'a'.repeat(64),
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  code: 'FEATURE_UNAVAILABLE',
                  error: 'This action is not available on this server.',
                }),
                {
                  status: 501,
                  headers: { 'Content-Type': 'application/json' },
                },
              ),
          }),
        (err) =>
          err.statusCode === 501 &&
          err.stageUnsupported === true &&
          /not available on this server/i.test(err.message),
      );
    });

    it('preserves err.parallelUnsupported and surfaces plain-text errors in upload helpers', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-http-test-'));
      const tmpFile = path.join(tmpDir, 'sample.bin');
      fs.writeFileSync(tmpFile, Buffer.from('hello world'));

      try {
        let seenParallelPin = null;
        await assert.rejects(
          () =>
            uploadFileParallel({
              baseUrl: 'http://127.0.0.1:5050',
              item: {
                fullPath: tmpFile,
                filename: 'sample.bin',
                relativePath: 'sample.bin',
                size: 11,
              },
              pin: '4321',
              fetchImpl: async (_url, init) => {
                seenParallelPin = init.headers['X-AirBridge-Pin'];
                return new Response('Parallel endpoint not implemented', {
                  status: 501,
                  headers: { 'Content-Type': 'text/plain' },
                });
              },
            }),
          (err) =>
            err.message === 'Parallel endpoint not implemented' &&
            err.statusCode === 501 &&
            err.parallelUnsupported === true,
        );
        assert.equal(seenParallelPin, '4321');

        let seenBatchPin = null;
        await assert.rejects(
          () =>
            uploadSmallBatch({
              baseUrl: 'http://127.0.0.1:5050',
              items: [
                {
                  fullPath: tmpFile,
                  filename: 'sample.bin',
                  relativePath: 'sample.bin',
                  size: 11,
                  blob: new Blob(['hello world']),
                },
              ],
              pin: '4321',
              fetchImpl: async (_url, init) => {
                seenBatchPin = init.headers['X-AirBridge-Pin'];
                return new Response('Entity too large', {
                  status: 413,
                  headers: { 'Content-Type': 'text/plain' },
                });
              },
            }),
          (err) => err.message === 'Entity too large' && err.statusCode === 413,
        );
        assert.equal(seenBatchPin, '4321');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
