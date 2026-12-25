import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAbortError, isAbortError } from '../src/utils/abortError.ts';
import {
  runUploadPreflight,
  type UploadPreflightManifestFile,
} from '../src/utils/uploadPreflight.ts';

const SAMPLE_FILES: UploadPreflightManifestFile[] = [
  { relativePath: 'docs/report.pdf', name: 'report.pdf', size: 1024 },
  { relativePath: 'photos/cover.png', name: 'cover.png', size: 2048 },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('abortError helpers', () => {
  it('creates an AbortError with default or custom message and detects abort-like errors', () => {
    const defaultErr = createAbortError();
    assert.equal(defaultErr.name, 'AbortError');
    assert.equal(defaultErr.message, 'Transfer cancelled');
    assert.equal(isAbortError(defaultErr), true);

    const customErr = createAbortError('Upload cancelled');
    assert.equal(customErr.name, 'AbortError');
    assert.equal(customErr.message, 'Upload cancelled');
    assert.equal(isAbortError(customErr), true);

    assert.equal(isAbortError({ name: 'AbortError' }), true);
    assert.equal(isAbortError(new Error('Other error')), false);
    assert.equal(isAbortError(null), false);
    assert.equal(isAbortError(undefined), false);
    assert.equal(isAbortError('AbortError'), false);
  });
});

describe('runUploadPreflight', () => {
  it('bypasses immediately when file manifest is empty', async () => {
    let fetchCalled = false;
    const result = await runUploadPreflight({
      files: [],
      sender: 'MacBook Pro',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => {
        fetchCalled = true;
        return jsonResponse({ status: 'approved' });
      }) as typeof fetch,
    });

    assert.equal(fetchCalled, false);
    assert.equal(result.status, 'approved');
    assert.equal(result.transferToken, undefined);
    assert.equal(result.skippedPaths.size, 0);
  });

  it('bypasses cleanly on HTTP 404 and HTTP 501 responses', async () => {
    for (const status of [404, 501]) {
      const result = await runUploadPreflight({
        files: SAMPLE_FILES,
        sender: 'MacBook Pro',
        preflightUrl: '/api/upload-preflight',
        preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
        getAuthHeaders: (extra) => extra ?? {},
        fetchImpl: (async () => new Response('Not implemented', { status })) as typeof fetch,
      });

      assert.equal(result.status, 'approved');
      assert.equal(result.transferToken, undefined);
      assert.equal(result.skippedPaths.size, 0);
    }
  });

  it('submits manifest with auth headers and returns immediate approval with transferToken', async () => {
    const requests: Array<{
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }> = [];

    const result = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'Studio Mac',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => ({ 'X-Airbridge-Host-Token': 'host-secret', ...(extra ?? {}) }),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          method: init?.method,
          headers: init?.headers as Record<string, string>,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return jsonResponse({ status: 'approved', transferToken: 'tok-immediate-1' });
      }) as typeof fetch,
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/upload-preflight');
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(requests[0].headers, {
      'X-Airbridge-Host-Token': 'host-secret',
      'Content-Type': 'application/json',
    });
    assert.deepEqual(JSON.parse(requests[0].body ?? '{}'), {
      sender: 'Studio Mac',
      files: SAMPLE_FILES,
    });

    assert.equal(result.status, 'approved');
    assert.equal(result.transferToken, 'tok-immediate-1');
    assert.equal(result.skippedPaths.size, 0);
  });

  it('long-polls pending sessions, invokes onPending once, and parses skip conflictActions', async () => {
    const pendingSessions: string[] = [];
    const urls: string[] = [];
    let pollCount = 0;

    const result = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'iPhone',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${encodeURIComponent(id)}/status?waitMs=5000`,
      getAuthHeaders: (extra) => ({ 'X-Airbridge-Device': 'dev-1', ...(extra ?? {}) }),
      onPending: (sessionId) => pendingSessions.push(sessionId),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        urls.push(url);
        if (urls.length === 1) {
          return jsonResponse({ status: 'pending', sessionId: 'sess/123' });
        }
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({ status: 'pending' });
        }
        return jsonResponse({
          status: 'approved',
          transferToken: 'tok-polled-2',
          conflictActions: {
            'docs/report.pdf': 'skip',
            'photos/cover.png': 'overwrite',
            'extra/keep.txt': 'rename',
          },
        });
      }) as typeof fetch,
    });

    assert.deepEqual(pendingSessions, ['sess/123']);
    assert.deepEqual(urls, [
      '/api/upload-preflight',
      '/api/upload-preflight/sess%2F123/status?waitMs=5000',
      '/api/upload-preflight/sess%2F123/status?waitMs=5000',
    ]);
    assert.equal(result.status, 'approved');
    assert.equal(result.transferToken, 'tok-polled-2');
    assert.deepEqual([...result.skippedPaths], ['docs/report.pdf']);
  });

  it('maps declined status with default PREFLIGHT_TRANSFER_DECLINED error code', async () => {
    const translatedCalls: Array<{ code: string | undefined; fallback: string }> = [];
    let call = 0;

    const result = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'iPad',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      translateError: (code, fallback) => {
        translatedCalls.push({ code, fallback });
        return `[${code ?? 'NONE'}] ${fallback}`;
      },
      fetchImpl: (async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ status: 'pending', sessionId: 'sess-decline' });
        }
        return jsonResponse({ status: 'declined' });
      }) as typeof fetch,
    });

    assert.equal(result.status, 'declined');
    assert.equal(result.error, '[PREFLIGHT_TRANSFER_DECLINED] Transfer declined by host');
    assert.deepEqual(translatedCalls, [
      { code: 'PREFLIGHT_TRANSFER_DECLINED', fallback: 'Transfer declined by host' },
    ]);
  });

  it('maps expired status with default PREFLIGHT_TRANSFER_TIMED_OUT error code', async () => {
    const translatedCalls: Array<{ code: string | undefined; fallback: string }> = [];
    let call = 0;

    const result = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'iPad',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      translateError: (code, fallback) => {
        translatedCalls.push({ code, fallback });
        return `[${code ?? 'NONE'}] ${fallback}`;
      },
      fetchImpl: (async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ status: 'pending', sessionId: 'sess-expire' });
        }
        return jsonResponse({ status: 'expired' });
      }) as typeof fetch,
    });

    assert.equal(result.status, 'expired');
    assert.equal(
      result.error,
      '[PREFLIGHT_TRANSFER_TIMED_OUT] Host did not respond before the transfer review timed out'
    );
    assert.deepEqual(translatedCalls, [
      {
        code: 'PREFLIGHT_TRANSFER_TIMED_OUT',
        fallback: 'Host did not respond before the transfer review timed out',
      },
    ]);
  });

  it('returns failed status on initial POST HTTP errors and status polling HTTP errors', async () => {
    const postErrorResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      translateError: (code, fallback) => `${code}:${fallback}`,
      fetchImpl: (async () =>
        jsonResponse({ errorCode: 'PREFLIGHT_LOW_DISK', error: 'Disk full' }, 507)) as typeof fetch,
    });

    assert.equal(postErrorResult.status, 'failed');
    assert.equal(postErrorResult.error, 'PREFLIGHT_LOW_DISK:Disk full');

    const postFallbackResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => new Response('not-json', { status: 503 })) as typeof fetch,
    });

    assert.equal(postFallbackResult.status, 'failed');
    assert.equal(postFallbackResult.error, 'Upload preflight failed (HTTP 503)');

    let call = 0;
    const pollErrorResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ status: 'pending', sessionId: 'sess-err' });
        }
        return new Response('bad gateway', { status: 502 });
      }) as typeof fetch,
    });

    assert.equal(pollErrorResult.status, 'failed');
    assert.equal(pollErrorResult.error, 'Failed to check host transfer approval');
  });

  it('returns failed status on network errors', async () => {
    const errResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });

    assert.equal(errResult.status, 'failed');
    assert.equal(errResult.error, 'Failed to fetch');

    const nonErrorResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => {
        throw 'offline';
      }) as typeof fetch,
    });

    assert.equal(nonErrorResult.status, 'failed');
    assert.equal(nonErrorResult.error, 'Upload preflight failed');
  });

  it('returns cancelled status when pre-aborted or aborted during POST or pending polling', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalled = false;

    const preResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      signal: preAborted.signal,
      fetchImpl: (async () => {
        fetchCalled = true;
        return jsonResponse({ status: 'approved' });
      }) as typeof fetch,
    });

    assert.equal(fetchCalled, false);
    assert.equal(preResult.status, 'cancelled');

    const postAbortResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: (async () => {
        throw createAbortError('Request aborted');
      }) as typeof fetch,
    });

    assert.equal(postAbortResult.status, 'cancelled');

    const pollAbortController = new AbortController();
    let call = 0;
    const pollAbortResult = await runUploadPreflight({
      files: SAMPLE_FILES,
      sender: 'MacBook',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      getAuthHeaders: (extra) => extra ?? {},
      signal: pollAbortController.signal,
      fetchImpl: (async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ status: 'pending', sessionId: 'sess-abort' });
        }
        pollAbortController.abort();
        return jsonResponse({ status: 'pending' });
      }) as typeof fetch,
    });

    assert.equal(pollAbortResult.status, 'cancelled');
  });
});
