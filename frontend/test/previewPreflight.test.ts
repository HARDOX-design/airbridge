import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  appendRetryNonce,
  formatHttpPreviewError,
  preflightPreviewUrl,
} from '../src/utils/previewPreflight.ts';

describe('previewPreflight utilities', () => {
  it('appends _retry nonce only when retryNonce > 0 and preserves query params and hashes', () => {
    assert.equal(appendRetryNonce('/api/files-raw/doc.pdf?pin=1234', 0), '/api/files-raw/doc.pdf?pin=1234');
    assert.equal(appendRetryNonce('/api/files-raw/doc.pdf', 1), '/api/files-raw/doc.pdf?_retry=1');
    assert.equal(
      appendRetryNonce('/api/files-raw/doc.pdf?pin=1234#page=2', 3),
      '/api/files-raw/doc.pdf?pin=1234&_retry=3#page=2'
    );
  });

  it('formats actionable HTTP preview error messages', () => {
    assert.match(formatHttpPreviewError(401), /401/);
    assert.match(formatHttpPreviewError(403), /403/);
    assert.match(formatHttpPreviewError(404), /404/);
    assert.match(formatHttpPreviewError(500), /500/);
    assert.equal(formatHttpPreviewError(403, 'Token expired'), 'Token expired (HTTP 403)');
    assert.match(formatHttpPreviewError(0), /Network error/i);
  });

  it('succeeds on HTTP 200 HEAD preflight', async () => {
    let seenMethod = '';
    let seenHeader = '';
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenMethod = init?.method || '';
      seenHeader = (init?.headers as Record<string, string>)?.['X-Test-Auth'] || '';
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const result = await preflightPreviewUrl('/api/files-raw/manual.pdf', {
      fetchImpl: mockFetch,
      headers: { 'X-Test-Auth': 'ok' },
    });
    assert.equal(seenMethod, 'HEAD');
    assert.equal(seenHeader, 'ok');
    assert.deepEqual(result, { ok: true, status: 200 });
  });

  it('returns actionable error for HTTP 401, 403, 404, and 500 PDF preflight responses', async () => {
    for (const status of [401, 403, 404, 500]) {
      const mockFetch = (async () =>
        new Response(null, { status })) as typeof fetch;

      const result = await preflightPreviewUrl('/api/files-raw/secret.pdf', {
        fetchImpl: mockFetch,
        headers: {},
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, status);
      assert.ok(result.error && result.error.includes(String(status)));
    }
  });

  it('falls back to a bounded Range GET when HEAD returns HTTP 405', async () => {
    const calls: Array<{ method?: string; range?: string }> = [];
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      calls.push({ method: init?.method, range: headers.Range });
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 405 });
      }
      return new Response('x', {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-0/1024' },
      });
    }) as typeof fetch;

    const result = await preflightPreviewUrl('/api/files-raw/manual.pdf', {
      fetchImpl: mockFetch,
      headers: {},
    });
    assert.deepEqual(calls, [
      { method: 'HEAD', range: undefined },
      { method: 'GET', range: 'bytes=0-0' },
    ]);
    assert.deepEqual(result, { ok: true, status: 206 });
  });

  it('rethrows AbortError when preflight is cancelled and handles network errors cleanly', async () => {
    const abortController = new AbortController();
    const abortFetch = (async () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;

    await assert.rejects(
      () =>
        preflightPreviewUrl('/api/files-raw/manual.pdf', {
          fetchImpl: abortFetch,
          signal: abortController.signal,
          headers: {},
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    const networkFailFetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const netResult = await preflightPreviewUrl('/api/files-raw/manual.pdf', {
      fetchImpl: networkFailFetch,
      headers: {},
    });
    assert.equal(netResult.ok, false);
    assert.equal(netResult.status, 0);
    assert.equal(netResult.error, 'Failed to fetch');
  });

  it('keeps video/audio streaming native without Blob URL buffering and gates PDF iframe on preflight', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const surfaceSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/MediaPreviewSurface.tsx'),
      'utf8'
    );
    assert.equal(surfaceSrc.includes('createObjectURL'), false, 'MediaPreviewSurface must not buffer media into Blob URLs');
    assert.ok(surfaceSrc.includes("kind === 'pdf' && pdfPreflightPassed"), 'PDF iframe must only mount after preflight passes');
    assert.ok(surfaceSrc.includes('controller.abort()'), 'PDF preflight must abort on unmount or file switch');
  });
});
