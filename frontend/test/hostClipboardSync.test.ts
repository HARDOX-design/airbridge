import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchHostClipboardSyncPolicy,
  patchHostClipboardSyncPolicy,
} from '../src/utils/hostClipboardSync.ts';

function withWindowOrigin<T>(origin: string, fn: () => Promise<T>): Promise<T> {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { origin },
  };
  return fn().finally(() => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
}

describe('hostClipboardSync API client', () => {
  it('resolves GET /api/clipboard/host-sync via serverUrl() with auth headers', async () => {
    await withWindowOrigin('https://airbridge.local:5443', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            paused: true,
            excludePasswords: false,
            hostClipboardSync: { paused: true, excludePasswords: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const result = await fetchHostClipboardSyncPolicy({
        fetchImpl: mockFetch,
        headers: { 'x-airbridge-host-token': 'secret-token' },
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://airbridge.local:5443/api/clipboard/host-sync');
      assert.equal(calls[0].init?.method, 'GET');
      assert.equal(calls[0].init?.cache, 'no-store');
      const headers = calls[0].init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.['x-airbridge-host-token'], 'secret-token');
      assert.deepEqual(result, {
        ok: true,
        policy: { paused: true, excludePasswords: false },
      });
    });
  });

  it('sends PATCH /api/clipboard/host-sync via serverUrl() with paused payload and auth headers', async () => {
    await withWindowOrigin('http://127.0.0.1:5050', async () => {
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
      assert.equal(calls[0].url, 'http://127.0.0.1:5050/api/clipboard/host-sync');
      assert.equal(calls[0].init?.method, 'PATCH');
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { paused: true });
      const headers = calls[0].init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.['x-airbridge-host-token'], 'secret-token');
      assert.deepEqual(result, {
        ok: true,
        policy: { paused: true, excludePasswords: true },
      });
    });
  });

  it('returns an error result when server rejects with 403 or network fails', async () => {
    await withWindowOrigin('http://127.0.0.1:5050', async () => {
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

      const forbiddenGetResult = await fetchHostClipboardSyncPolicy({
        fetchImpl: forbiddenFetch,
      });
      assert.deepEqual(forbiddenGetResult, {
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
});
