import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { uploadCameraSnapWithPreflight } from '../src/utils/cameraSnapUpload.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('uploadCameraSnapWithPreflight', () => {
  it('uploads immediately when preflight approves without Receive Review', async () => {
    const calls: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: BodyInit | null }> = [];
    const blob = new Blob(['fake-jpeg-bytes'], { type: 'image/jpeg' });
    let pendingCalled = false;
    let uploadingCalled = false;

    const result = await uploadCameraSnapWithPreflight({
      blob,
      filename: 'AndroidSnap_1001.jpg',
      sender: 'Pixel 9',
      note: 'Lunch receipt',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => ({ 'X-Airbridge-Device-Id': 'dev-1', ...(extra ?? {}) }),
      fallbackUploadError: 'Failed to send photo',
      onPending: () => {
        pendingCalled = true;
      },
      onUploading: () => {
        uploadingCalled = true;
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          headers: init?.headers as Record<string, string>,
          body: init?.body,
        });
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'approved' });
        }
        return jsonResponse({ success: true }, 200);
      }) as typeof fetch,
    });

    assert.deepEqual(result, { status: 'uploaded' });
    assert.equal(pendingCalled, false);
    assert.equal(uploadingCalled, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, '/api/upload-preflight');
    assert.deepEqual(JSON.parse(String(calls[0].body)), {
      sender: 'Pixel 9',
      files: [{ relativePath: 'AndroidSnap_1001.jpg', name: 'AndroidSnap_1001.jpg', size: blob.size }],
    });
    assert.equal(calls[1].url, '/api/upload-snap');
    assert.equal(calls[1].headers?.['X-Airbridge-Preflight-Token'], undefined);
    assert.ok(calls[1].body instanceof FormData);
    assert.equal(calls[1].body.get('sender'), 'Pixel 9');
    assert.equal(calls[1].body.get('note'), 'Lunch receipt');
  });

  it('waits for host approval under Receive Review and attaches X-Airbridge-Preflight-Token', async () => {
    const events: string[] = [];
    let uploadHeaders: Record<string, string> | undefined;
    let pollCount = 0;

    const result = await uploadCameraSnapWithPreflight({
      blob: new Blob(['snap-bytes'], { type: 'image/jpeg' }),
      filename: 'AndroidSnap_2002.jpg',
      sender: 'iPhone 16',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => ({ 'X-Airbridge-Device-Id': 'dev-2', ...(extra ?? {}) }),
      fallbackUploadError: 'Failed to send photo',
      onPending: (sessionId) => {
        events.push(`pending:${sessionId}`);
      },
      onUploading: () => {
        events.push('uploading');
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'pending', sessionId: 'sess-42' });
        }
        if (url === '/api/upload-preflight/sess-42/status?waitMs=5000') {
          pollCount += 1;
          if (pollCount === 1) {
            return jsonResponse({ status: 'pending' });
          }
          return jsonResponse({ status: 'approved', transferToken: 'pf-tok-999' });
        }
        if (url === '/api/upload-snap') {
          uploadHeaders = init?.headers as Record<string, string>;
          return jsonResponse({ success: true });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch,
    });

    assert.deepEqual(result, { status: 'uploaded' });
    assert.deepEqual(events, ['pending:sess-42', 'uploading']);
    assert.equal(pollCount, 2);
    assert.equal(uploadHeaders?.['X-Airbridge-Preflight-Token'], 'pf-tok-999');
  });

  it('returns localized error when host declines Receive Review', async () => {
    const result = await uploadCameraSnapWithPreflight({
      blob: new Blob(['snap-bytes'], { type: 'image/jpeg' }),
      filename: 'AndroidSnap_3003.jpg',
      sender: 'Pixel 9',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => extra ?? {},
      translatePreflightError: (code, fallback) =>
        code === 'PREFLIGHT_TRANSFER_DECLINED' ? 'Localized: host declined transfer' : fallback,
      fallbackUploadError: 'Failed to send photo',
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'pending', sessionId: 'sess-decline' });
        }
        return jsonResponse({ status: 'declined', errorCode: 'PREFLIGHT_TRANSFER_DECLINED' });
      }) as typeof fetch,
    });

    assert.deepEqual(result, {
      status: 'failed',
      error: 'Localized: host declined transfer',
    });
  });

  it('surfaces HTTP 507 disk quota error message from /api/upload-snap', async () => {
    const result = await uploadCameraSnapWithPreflight({
      blob: new Blob(['snap-bytes'], { type: 'image/jpeg' }),
      filename: 'AndroidSnap_507.jpg',
      sender: 'Pixel 9',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => extra ?? {},
      fallbackUploadError: 'Failed to send photo',
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'approved', transferToken: 'tok-507' });
        }
        return jsonResponse({ error: 'Insufficient disk space on host storage' }, 507);
      }) as typeof fetch,
    });

    assert.deepEqual(result, {
      status: 'failed',
      error: 'Insufficient disk space on host storage',
    });
  });

  it('translates server errorCode returned by /api/upload-snap', async () => {
    const result = await uploadCameraSnapWithPreflight({
      blob: new Blob(['snap-bytes'], { type: 'image/jpeg' }),
      filename: 'AndroidSnap_403.jpg',
      sender: 'Pixel 9',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => extra ?? {},
      translatePreflightError: (code, fallback) =>
        code === 'PREFLIGHT_TOKEN_EXPIRED' ? 'Localized: approval token expired' : fallback,
      fallbackUploadError: 'Failed to send photo',
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'approved', transferToken: 'tok-expired' });
        }
        return jsonResponse(
          { error: 'Token expired', errorCode: 'PREFLIGHT_TOKEN_EXPIRED' },
          403
        );
      }) as typeof fetch,
    });

    assert.deepEqual(result, {
      status: 'failed',
      error: 'Localized: approval token expired',
    });
  });

  it('cancels cleanly when AbortController aborts during pending polling', async () => {
    const controller = new AbortController();
    let uploadAttempted = false;

    const result = await uploadCameraSnapWithPreflight({
      blob: new Blob(['snap-bytes'], { type: 'image/jpeg' }),
      filename: 'AndroidSnap_cancel.jpg',
      sender: 'Pixel 9',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload-snap',
      getAuthHeaders: (extra) => extra ?? {},
      fallbackUploadError: 'Failed to send photo',
      signal: controller.signal,
      onPending: () => {
        controller.abort();
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === '/api/upload-preflight') {
          return jsonResponse({ status: 'pending', sessionId: 'sess-cancel' });
        }
        if (url === '/api/upload-snap') {
          uploadAttempted = true;
        }
        return jsonResponse({ status: 'pending' });
      }) as typeof fetch,
    });

    assert.deepEqual(result, { status: 'cancelled' });
    assert.equal(uploadAttempted, false);
  });
});
