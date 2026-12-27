import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { patchHostClipboardSyncPolicy } from '../src/utils/hostClipboardSync.ts';

describe('patchHostClipboardSyncPolicy', () => {
  it('sends PATCH /api/clipboard/host-sync with paused payload and auth headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          success: true,
          paused: true,
          excludePasswords: true,
          hostClipboardSync: { paused: true, excludePasswords: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await patchHostClipboardSyncPolicy(
      { paused: true },
      {
        fetchImpl: mockFetch,
        headers: { 'x-airbridge-host-token': 'secret-token' },
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/clipboard/host-sync');
    assert.equal(calls[0].init?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { paused: true });
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    assert.equal(headers?.['x-airbridge-host-token'], 'secret-token');
    assert.deepEqual(result, {
      ok: true,
      policy: { paused: true, excludePasswords: true },
    });
  });

  it('returns an error result when server rejects with 403 or network fails', async () => {
    const forbiddenFetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Only the host machine can update host clipboard sync policy' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const forbiddenResult = await patchHostClipboardSyncPolicy(
      { paused: true },
      { fetchImpl: forbiddenFetch },
    );
    assert.deepEqual(forbiddenResult, {
      ok: false,
      error: 'Only the host machine can update host clipboard sync policy',
    });

    const failingFetch = (async () => {
      throw new Error('Network disconnected');
    }) as unknown as typeof fetch;

    const networkResult = await patchHostClipboardSyncPolicy(
      { paused: false },
      { fetchImpl: failingFetch },
    );
    assert.deepEqual(networkResult, {
      ok: false,
      error: 'Network disconnected',
    });
  });
});
