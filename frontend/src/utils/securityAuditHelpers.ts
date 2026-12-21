export interface SecurityAuditEvent {
  id: string;
  timestamp: string;
  type: string;
  ip: string;
  detail: string;
}

export interface SecurityAuditState {
  events: SecurityAuditEvent[];
  loading: boolean;
  hasLoaded: boolean;
  error: string | null;
}

export type SecurityAuditAction =
  | { type: 'FETCH_START' }
  | { type: 'FETCH_SUCCESS'; events: SecurityAuditEvent[] }
  | { type: 'FETCH_ERROR'; error: string }
  | { type: 'RESET' };

export type AuditLogViewState = 'loading' | 'error' | 'stale_error' | 'empty' | 'list';

export const INITIAL_SECURITY_AUDIT_STATE: SecurityAuditState = {
  events: [],
  loading: false,
  hasLoaded: false,
  error: null,
};

export function createInitialSecurityAuditState(loading = false): SecurityAuditState {
  return {
    ...INITIAL_SECURITY_AUDIT_STATE,
    loading,
  };
}

export function securityAuditReducer(
  state: SecurityAuditState,
  action: SecurityAuditAction
): SecurityAuditState {
  switch (action.type) {
    case 'FETCH_START':
      return {
        ...state,
        loading: true,
        error: null,
      };
    case 'FETCH_SUCCESS':
      return {
        events: action.events,
        loading: false,
        hasLoaded: true,
        error: null,
      };
    case 'FETCH_ERROR':
      return {
        ...state,
        loading: false,
        error: action.error,
      };
    case 'RESET':
      return INITIAL_SECURITY_AUDIT_STATE;
    default:
      return state;
  }
}

export function getAuditLogViewState(state: SecurityAuditState): AuditLogViewState {
  if (state.loading && !state.hasLoaded && state.events.length === 0) {
    return 'loading';
  }
  if (state.error) {
    return state.events.length > 0 ? 'stale_error' : 'error';
  }
  if (state.events.length === 0) {
    return 'empty';
  }
  return 'list';
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

export function toggleExpandedAuditId(current: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(current);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}
