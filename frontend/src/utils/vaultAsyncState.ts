export type VaultAsyncStatus = 'loading' | 'ready' | 'stale_error' | 'error';

export interface VaultAsyncState<T> {
  status: VaultAsyncStatus;
  files: T[];
  error: string | null;
  isRefreshing: boolean;
}

export function createInitialVaultState<T>(cachedFiles: T[]): VaultAsyncState<T> {
  const hasCachedFiles = cachedFiles.length > 0;
  return {
    status: hasCachedFiles ? 'ready' : 'loading',
    files: cachedFiles,
    error: null,
    isRefreshing: true,
  };
}

export function transitionVaultFetchStart<T>(state: VaultAsyncState<T>): VaultAsyncState<T> {
  if (state.files.length === 0) {
    return {
      ...state,
      status: 'loading',
      error: null,
      isRefreshing: true,
    };
  }
  return {
    ...state,
    isRefreshing: true,
  };
}

export function transitionVaultFetchSuccess<T>(files: T[]): VaultAsyncState<T> {
  return {
    status: 'ready',
    files,
    error: null,
    isRefreshing: false,
  };
}

export function transitionVaultFetchError<T>(
  state: VaultAsyncState<T>,
  errorMessage: string
): VaultAsyncState<T> {
  const normalizedError = errorMessage.trim() || 'Unable to load shared files';
  return {
    ...state,
    status: state.files.length > 0 ? 'stale_error' : 'error',
    error: normalizedError,
    isRefreshing: false,
  };
}

export function shouldAutoRefetchOnReconnect(
  wasConnected: boolean,
  isConnected: boolean,
  hasDisconnected: boolean,
  status: VaultAsyncStatus
): boolean {
  if (wasConnected || !isConnected) {
    return false;
  }
  return hasDisconnected || status === 'error' || status === 'stale_error';
}

export async function extractResponseErrorMessage(
  res: Response,
  fallbackMessage?: string
): Promise<string> {
  try {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json') || contentType === '') {
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
        const trimmed = (data as { error: string }).error.trim();
        if (trimmed) return trimmed;
      }
    }
  } catch {
    // Fall back to HTTP status message below
  }

  if (fallbackMessage && fallbackMessage.trim()) {
    return fallbackMessage.trim();
  }
  return `HTTP ${res.status}`;
}
