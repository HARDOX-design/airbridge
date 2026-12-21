import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createInitialVaultState,
  extractResponseErrorMessage,
  shouldAutoRefetchOnReconnect,
  transitionVaultFetchError,
  transitionVaultFetchStart,
  transitionVaultFetchSuccess,
} from '../src/utils/vaultAsyncState.ts';

describe('vaultAsyncState state machine', () => {
  it('starts in loading when uncached and ready when cached files exist', () => {
    const uncached = createInitialVaultState<{ name: string }>([]);
    assert.equal(uncached.status, 'loading');
    assert.deepEqual(uncached.files, []);
    assert.equal(uncached.error, null);
    assert.equal(uncached.isRefreshing, true);

    const cached = createInitialVaultState([{ name: 'report.pdf' }]);
    assert.equal(cached.status, 'ready');
    assert.equal(cached.files.length, 1);
    assert.equal(cached.error, null);
    assert.equal(cached.isRefreshing, true);
  });

  it('transitions from loading to error when uncached fetch fails, then back to loading on retry and ready on success', () => {
    const initial = createInitialVaultState<{ name: string }>([]);
    const failed = transitionVaultFetchError(initial, 'HTTP 500');
    assert.equal(failed.status, 'error');
    assert.equal(failed.error, 'HTTP 500');
    assert.equal(failed.isRefreshing, false);
    assert.deepEqual(failed.files, []);

    const retrying = transitionVaultFetchStart(failed);
    assert.equal(retrying.status, 'loading');
    assert.equal(retrying.error, null);
    assert.equal(retrying.isRefreshing, true);

    const recovered = transitionVaultFetchSuccess([{ name: 'demo.png' }]);
    assert.equal(recovered.status, 'ready');
    assert.equal(recovered.error, null);
    assert.equal(recovered.isRefreshing, false);
    assert.deepEqual(recovered.files, [{ name: 'demo.png' }]);
  });

  it('transitions to stale_error when cached files exist and clears cleanly on recovery', () => {
    const cached = createInitialVaultState([{ name: 'notes.txt' }]);
    const stale = transitionVaultFetchError(cached, 'Failed to fetch');
    assert.equal(stale.status, 'stale_error');
    assert.equal(stale.error, 'Failed to fetch');
    assert.equal(stale.files.length, 1);
    assert.equal(stale.isRefreshing, false);

    const retrying = transitionVaultFetchStart(stale);
    assert.equal(retrying.status, 'stale_error');
    assert.equal(retrying.files.length, 1);
    assert.equal(retrying.isRefreshing, true);

    const fresh = transitionVaultFetchSuccess([{ name: 'notes.txt' }, { name: 'slides.pdf' }]);
    assert.equal(fresh.status, 'ready');
    assert.equal(fresh.error, null);
    assert.equal(fresh.files.length, 2);
  });

  it('triggers automatic refetch on WebSocket reconnect after disconnect or error', () => {
    // Reconnect after disconnect
    assert.equal(shouldAutoRefetchOnReconnect(false, true, true, 'ready'), true);
    // Initial connect when initial fetch already failed into error / stale_error
    assert.equal(shouldAutoRefetchOnReconnect(false, true, false, 'error'), true);
    assert.equal(shouldAutoRefetchOnReconnect(false, true, false, 'stale_error'), true);
    // Healthy initial connect does not need redundant double-fetch
    assert.equal(shouldAutoRefetchOnReconnect(false, true, false, 'ready'), false);
    assert.equal(shouldAutoRefetchOnReconnect(false, true, false, 'loading'), false);
    // Staying connected or disconnecting should not trigger reconnect refetch
    assert.equal(shouldAutoRefetchOnReconnect(true, true, true, 'error'), false);
    assert.equal(shouldAutoRefetchOnReconnect(true, false, true, 'error'), false);
  });

  it('extracts JSON error messages from failed responses with status fallback', async () => {
    const jsonRes = new Response(JSON.stringify({ error: 'Room PIN required' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(await extractResponseErrorMessage(jsonRes), 'Room PIN required');

    const textRes = new Response('Bad Gateway', {
      status: 502,
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(await extractResponseErrorMessage(textRes), 'HTTP 502');
    assert.equal(await extractResponseErrorMessage(textRes, 'Custom fallback'), 'Custom fallback');
  });

  it('verifies useVaultFiles performs immediate initial fetch with AbortController cleanup', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const hookSrc = fs.readFileSync(
      path.resolve(testDir, '../src/hooks/useVaultFiles.ts'),
      'utf8'
    );
    assert.ok(hookSrc.includes('new AbortController()'), 'useVaultFiles must create an AbortController');
    assert.ok(hookSrc.includes('abortControllerRef.current?.abort()'), 'useVaultFiles must abort in-flight fetches on unmount');
    assert.ok(hookSrc.includes('shouldAutoRefetchOnReconnect('), 'useVaultFiles must auto-refetch on WebSocket reconnect');
    assert.ok(hookSrc.includes('REFRESH_DEBOUNCE_MS = 300'), 'useVaultFiles must preserve 300ms burst coalescing for updates');
  });
});
