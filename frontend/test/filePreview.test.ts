import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_CHARS,
  PREVIEW_TRUNCATED_SUFFIX,
  decodeBoundedTextPreview,
  fetchBoundedTextPreview,
  isEmptyFileRangeResponse,
} from '../src/utils/filePreview.ts';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

describe('filePreview bounded text helpers', () => {
  it('detects empty-file HTTP 416 range responses', () => {
    assert.equal(isEmptyFileRangeResponse(416, 'bytes */0'), true);
    assert.equal(isEmptyFileRangeResponse(416, '  BYTES   */0  '), true);
    assert.equal(isEmptyFileRangeResponse(416, 'bytes */128'), false);
    assert.equal(isEmptyFileRangeResponse(416, 'bytes 0-0/1'), false);
    assert.equal(isEmptyFileRangeResponse(416, null), false);
    assert.equal(isEmptyFileRangeResponse(200, 'bytes */0'), false);
    assert.equal(isEmptyFileRangeResponse(206, 'bytes */0'), false);
  });

  it('decodes full HTTP 200 UTF-8 content without truncation suffix', () => {
    const encoded = new TextEncoder().encode('Hello, AirBridge — 日本語!');
    const result = decodeBoundedTextPreview(toArrayBuffer(encoded), 200, null, encoded.byteLength);
    assert.equal(result, 'Hello, AirBridge — 日本語!');
  });

  it('decodes complete HTTP 206 range without truncation suffix', () => {
    const encoded = new TextEncoder().encode('hello');
    const result = decodeBoundedTextPreview(toArrayBuffer(encoded), 206, 'bytes 0-4/5', 5);
    assert.equal(result, 'hello');
  });

  it('decodes partial HTTP 206 range cleanly across split multi-byte UTF-8 boundary', () => {
    // 'é' is [0xc3, 0xa9]; '€' is [0xe2, 0x82, 0xac]
    // Cut off the final byte of '€' to simulate a mid-character range boundary
    const fullBytes = new TextEncoder().encode('café€');
    const partialBytes = fullBytes.slice(0, fullBytes.byteLength - 1);
    const contentRange = `bytes 0-${partialBytes.byteLength - 1}/${fullBytes.byteLength}`;

    const result = decodeBoundedTextPreview(
      toArrayBuffer(partialBytes),
      206,
      contentRange,
      fullBytes.byteLength
    );

    assert.equal(result, `café${PREVIEW_TRUNCATED_SUFFIX}`);
    assert.equal(result.includes('\uFFFD'), false);
  });

  it('falls back to expectedFileSize when HTTP 206 Content-Range total is unknown or missing', () => {
    const partialBytes = new TextEncoder().encode('abc');
    const unknownTotal = decodeBoundedTextPreview(
      toArrayBuffer(partialBytes),
      206,
      'bytes 0-2/*',
      10
    );
    assert.equal(unknownTotal, `abc${PREVIEW_TRUNCATED_SUFFIX}`);

    const missingRange = decodeBoundedTextPreview(
      toArrayBuffer(partialBytes),
      206,
      null,
      10
    );
    assert.equal(missingRange, `abc${PREVIEW_TRUNCATED_SUFFIX}`);

    const exactSize = decodeBoundedTextPreview(
      toArrayBuffer(partialBytes),
      206,
      'bytes 0-2/*',
      3
    );
    assert.equal(exactSize, 'abc');
  });

  it('clips decoded text exceeding PREVIEW_MAX_CHARS and appends truncation suffix', () => {
    const oversized = 'a'.repeat(PREVIEW_MAX_CHARS + 50);
    const encoded = new TextEncoder().encode(oversized);

    const result = decodeBoundedTextPreview(toArrayBuffer(encoded), 200, null);
    assert.equal(result.length, PREVIEW_MAX_CHARS + PREVIEW_TRUNCATED_SUFFIX.length);
    assert.equal(result, 'a'.repeat(PREVIEW_MAX_CHARS) + PREVIEW_TRUNCATED_SUFFIX);
  });

  it('sends Range header by default, omits it when includeRangeHeader is false, and forwards options', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const controller = new AbortController();
    const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response('preview text', { status: 200 });
    }) as typeof fetch;

    const textWithRange = await fetchBoundedTextPreview('/api/files-raw/notes.txt', {
      headers: { Authorization: 'Bearer tok' },
      credentials: 'same-origin',
      signal: controller.signal,
      expectedFileSize: 12,
      fetchImpl: mockFetch,
    });

    assert.equal(textWithRange, 'preview text');
    assert.equal(seen[0].url, '/api/files-raw/notes.txt');
    assert.equal(seen[0].init?.credentials, 'same-origin');
    assert.equal(seen[0].init?.signal, controller.signal);
    assert.deepEqual(seen[0].init?.headers, {
      Authorization: 'Bearer tok',
      Range: `bytes=0-${PREVIEW_MAX_BYTES - 1}`,
    });

    await fetchBoundedTextPreview('/api/files-raw/empty.txt', {
      headers: { 'X-Device': 'abc' },
      includeRangeHeader: false,
      fetchImpl: mockFetch,
    });

    assert.equal(seen[1].init?.credentials, undefined);
    assert.deepEqual(seen[1].init?.headers, { 'X-Device': 'abc' });
  });

  it('returns empty string for HTTP 416 empty-file responses and decodes HTTP 206 partial responses', async () => {
    const emptyFetch = (async () =>
      new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */0' },
      })) as typeof fetch;

    const emptyText = await fetchBoundedTextPreview('/api/files-raw/empty.txt', {
      fetchImpl: emptyFetch,
    });
    assert.equal(emptyText, '');

    const partialFetch = (async () =>
      new Response('hello', {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-4/100' },
      })) as typeof fetch;

    const partialText = await fetchBoundedTextPreview('/api/files-raw/large.txt', {
      expectedFileSize: 100,
      fetchImpl: partialFetch,
    });
    assert.equal(partialText, `hello${PREVIEW_TRUNCATED_SUFFIX}`);
  });

  it('throws HTTP status errors on non-OK responses and propagates AbortError', async () => {
    const notFoundFetch = (async () => new Response('missing', { status: 404 })) as typeof fetch;
    await assert.rejects(
      () => fetchBoundedTextPreview('/api/files-raw/missing.txt', { fetchImpl: notFoundFetch }),
      (err: unknown) => err instanceof Error && err.message === 'HTTP 404'
    );

    const nonEmpty416Fetch = (async () =>
      new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */50' },
      })) as typeof fetch;
    await assert.rejects(
      () => fetchBoundedTextPreview('/api/files-raw/bad-range.txt', { fetchImpl: nonEmpty416Fetch }),
      (err: unknown) => err instanceof Error && err.message === 'HTTP 416'
    );

    const abortFetch = (async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;
    await assert.rejects(
      () => fetchBoundedTextPreview('/api/files-raw/cancel.txt', { fetchImpl: abortFetch }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
  });
});
