import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INITIAL_SECURITY_AUDIT_STATE,
  createInitialSecurityAuditState,
  getAuditLogViewState,
  isAbortError,
  securityAuditReducer,
  toggleExpandedAuditId,
  type SecurityAuditEvent,
} from '../src/utils/securityAuditHelpers.ts';

const SAMPLE_EVENTS: SecurityAuditEvent[] = [
  {
    id: 'evt-1',
    timestamp: '2026-04-01T12:00:00.000Z',
    type: 'pin_failed',
    ip: '192.168.1.44',
    detail: 'Invalid 4-digit PIN entered from 192.168.1.44 (attempt 2 of 5)',
  },
  {
    id: 'evt-2',
    timestamp: '2026-04-01T11:58:00.000Z',
    type: 'symlink_blocked',
    ip: '192.168.1.50',
    detail: '',
  },
];

describe('securityAuditHelpers state reducer and view states', () => {
  it('distinguishes initial loading from empty state before first fetch completes', () => {
    const initialLoading = createInitialSecurityAuditState(true);
    assert.equal(getAuditLogViewState(initialLoading), 'loading');

    const idleEmpty = INITIAL_SECURITY_AUDIT_STATE;
    assert.equal(getAuditLogViewState(idleEmpty), 'empty');

    const loadedEmpty = securityAuditReducer(initialLoading, {
      type: 'FETCH_SUCCESS',
      events: [],
    });
    assert.equal(loadedEmpty.loading, false);
    assert.equal(loadedEmpty.hasLoaded, true);
    assert.equal(loadedEmpty.error, null);
    assert.equal(getAuditLogViewState(loadedEmpty), 'empty');
  });

  it('surfaces error view state when initial fetch fails instead of false empty state', () => {
    const loading = createInitialSecurityAuditState(true);
    const failed = securityAuditReducer(loading, {
      type: 'FETCH_ERROR',
      error: 'Unable to load security audit log.',
    });
    assert.equal(failed.loading, false);
    assert.equal(failed.hasLoaded, false);
    assert.equal(failed.error, 'Unable to load security audit log.');
    assert.equal(getAuditLogViewState(failed), 'error');

    // Retrying clears the error and returns to initial loading skeletons
    const retrying = securityAuditReducer(failed, { type: 'FETCH_START' });
    assert.equal(retrying.loading, true);
    assert.equal(retrying.error, null);
    assert.equal(getAuditLogViewState(retrying), 'loading');

    const recovered = securityAuditReducer(retrying, {
      type: 'FETCH_SUCCESS',
      events: SAMPLE_EVENTS,
    });
    assert.equal(getAuditLogViewState(recovered), 'list');
    assert.equal(recovered.events.length, 2);
  });

  it('preserves stale events and surfaces stale_error when a manual refresh fails', () => {
    const loaded = securityAuditReducer(createInitialSecurityAuditState(true), {
      type: 'FETCH_SUCCESS',
      events: SAMPLE_EVENTS,
    });
    assert.equal(getAuditLogViewState(loaded), 'list');

    // Manual refresh starts: keep existing events visible while spinning refresh icon
    const refreshing = securityAuditReducer(loaded, { type: 'FETCH_START' });
    assert.equal(refreshing.loading, true);
    assert.equal(refreshing.error, null);
    assert.equal(refreshing.events.length, 2);
    assert.equal(getAuditLogViewState(refreshing), 'list');

    // Manual refresh fails: keep stale events visible below error banner
    const staleFailed = securityAuditReducer(refreshing, {
      type: 'FETCH_ERROR',
      error: 'Network timeout',
    });
    assert.equal(staleFailed.loading, false);
    assert.equal(staleFailed.events.length, 2);
    assert.equal(staleFailed.error, 'Network timeout');
    assert.equal(getAuditLogViewState(staleFailed), 'stale_error');

    // Subsequent retry succeeds and clears error
    const retryStart = securityAuditReducer(staleFailed, { type: 'FETCH_START' });
    assert.equal(retryStart.error, null);
    const retryOk = securityAuditReducer(retryStart, {
      type: 'FETCH_SUCCESS',
      events: [SAMPLE_EVENTS[0]],
    });
    assert.equal(getAuditLogViewState(retryOk), 'list');
    assert.equal(retryOk.events.length, 1);
  });

  it('detects AbortError instances and DOMException-like abort objects', () => {
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    assert.equal(isAbortError(abortErr), true);
    assert.equal(isAbortError({ name: 'AbortError' }), true);
    assert.equal(isAbortError(new TypeError('Failed to fetch')), false);
    assert.equal(isAbortError(null), false);
    assert.equal(isAbortError('AbortError'), false);
  });

  it('toggles expanded audit event IDs immutably', () => {
    const initial = new Set<string>();
    const expanded = toggleExpandedAuditId(initial, 'evt-1');
    assert.equal(initial.has('evt-1'), false);
    assert.equal(expanded.has('evt-1'), true);

    const collapsed = toggleExpandedAuditId(expanded, 'evt-1');
    assert.equal(expanded.has('evt-1'), true);
    assert.equal(collapsed.has('evt-1'), false);
  });
});
