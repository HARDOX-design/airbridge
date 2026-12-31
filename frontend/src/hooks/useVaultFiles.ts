import { useState, useEffect, useRef, useCallback } from 'react';
import { isAbortError } from '../utils/abortError';
import { serverUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import type { UploadedFileItem } from './useWebSocket';
import {
  createInitialVaultState,
  extractResponseErrorMessage,
  shouldAutoRefetchOnReconnect,
  transitionVaultFetchError,
  transitionVaultFetchStart,
  transitionVaultFetchSuccess,
  type VaultAsyncState,
  type VaultAsyncStatus,
} from '../utils/vaultAsyncState';

export type { VaultAsyncStatus };

export interface VaultFileItem extends UploadedFileItem {
  relPath?: string;
  isDirectory?: boolean;
  fileCount?: number;
}

const CACHED_FILES_KEY = 'airbridge_cached_files';
const REFRESH_DEBOUNCE_MS = 300;

function readCachedFiles(): VaultFileItem[] {
  try {
    const cached = localStorage.getItem(CACHED_FILES_KEY);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore storage/parse errors
  }
  return [];
}

function persistCachedFiles(files: VaultFileItem[]): void {
  try {
    localStorage.setItem(CACHED_FILES_KEY, JSON.stringify(files));
  } catch {
    // Ignore storage quota/access errors
  }
}

export function useVaultFiles(
  recentUploadedFiles: UploadedFileItem[],
  isConnected: boolean = true
) {
  const [vaultState, setVaultState] = useState<VaultAsyncState<VaultFileItem>>(() =>
    createInitialVaultState(readCachedFiles())
  );

  const isMountedRef = useRef(true);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pendingRefetchRef = useRef(false);
  const hasMountedRecentRef = useRef(false);
  const prevConnectedRef = useRef(isConnected);
  const hasDisconnectedRef = useRef(false);
  const statusRef = useRef<VaultAsyncStatus>(vaultState.status);

  useEffect(() => {
    statusRef.current = vaultState.status;
  }, [vaultState.status]);

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const fetchFiles = useCallback((): Promise<void> => {
    const runFetch = (): Promise<void> => {
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return inFlightRef.current;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      const request = (async () => {
        try {
          const headers = getAuthHeaders();
          const res = await fetch(serverUrl('/api/files'), {
            headers,
            signal: controller.signal,
          });
          if (!res.ok) {
            const errMsg = await extractResponseErrorMessage(res, `HTTP ${res.status}`);
            if (isMountedRef.current) {
              setVaultState((prev) => transitionVaultFetchError(prev, errMsg));
            }
            return;
          }

          const data = await res.json();
          const filesList: VaultFileItem[] = Array.isArray(data.files) ? data.files : [];
          persistCachedFiles(filesList);
          if (isMountedRef.current) {
            setVaultState(transitionVaultFetchSuccess(filesList));
          }
        } catch (err) {
          if (isAbortError(err)) {
            return;
          }
          const errMsg = err instanceof Error && err.message ? err.message : 'Network error';
          if (isMountedRef.current) {
            setVaultState((prev) => transitionVaultFetchError(prev, errMsg));
          }
        } finally {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
          inFlightRef.current = null;
          if (pendingRefetchRef.current && isMountedRef.current) {
            pendingRefetchRef.current = false;
            clearDebounceTimer();
            debounceTimerRef.current = setTimeout(() => {
              debounceTimerRef.current = null;
              void runFetch();
            }, REFRESH_DEBOUNCE_MS);
          }
        }
      })();

      inFlightRef.current = request;
      return request;
    };

    return runFetch();
  }, [clearDebounceTimer]);

  const scheduleRefresh = useCallback(() => {
    clearDebounceTimer();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void fetchFiles();
    }, REFRESH_DEBOUNCE_MS);
  }, [clearDebounceTimer, fetchFiles]);

  const retryFiles = useCallback(() => {
    clearDebounceTimer();
    setVaultState((prev) => transitionVaultFetchStart(prev));
    void fetchFiles();
  }, [clearDebounceTimer, fetchFiles]);

  const removeFilesOptimistically = useCallback((names: string | string[]) => {
    const targets = new Set(Array.isArray(names) ? names : [names]);
    if (targets.size === 0) return;
    setVaultState((prev) => {
      const updated = prev.files.filter((f) => !targets.has(f.name));
      if (updated.length === prev.files.length) return prev;
      persistCachedFiles(updated);
      return {
        ...prev,
        files: updated,
      };
    });
  }, []);

  // Immediate initial fetch on mount (no 300ms delay) + AbortController cleanup on unmount
  useEffect(() => {
    isMountedRef.current = true;
    void fetchFiles();
    return () => {
      isMountedRef.current = false;
      clearDebounceTimer();
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [clearDebounceTimer, fetchFiles]);

  // Coalesce burst upload/delete updates to recentUploadedFiles after initial mount
  useEffect(() => {
    if (!hasMountedRecentRef.current) {
      hasMountedRecentRef.current = true;
      return;
    }
    scheduleRefresh();
  }, [recentUploadedFiles, scheduleRefresh]);

  // Automatically recover when WebSocket connectivity returns
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = isConnected;
    if (!isConnected) {
      hasDisconnectedRef.current = true;
      return;
    }
    if (shouldAutoRefetchOnReconnect(wasConnected, isConnected, hasDisconnectedRef.current, statusRef.current)) {
      hasDisconnectedRef.current = false;
      clearDebounceTimer();
      void fetchFiles();
    }
  }, [clearDebounceTimer, fetchFiles, isConnected]);

  // Listen for WebSocket file_deleted / files_deleted broadcasts and coalesce burst refreshes
  useEffect(() => {
    const handleFileDeleted = (e: Event) => {
      const customEvent = e as CustomEvent<{ filename?: string; filenames?: string[] }>;
      const deletedNames = Array.isArray(customEvent.detail?.filenames)
        ? customEvent.detail.filenames
        : customEvent.detail?.filename
          ? [customEvent.detail.filename]
          : [];
      if (deletedNames.length > 0) {
        removeFilesOptimistically(deletedNames);
      }
      scheduleRefresh();
    };
    const handleVaultChanged = () => {
      scheduleRefresh();
    };
    window.addEventListener('airbridge_file_deleted', handleFileDeleted);
    window.addEventListener('airbridge_vault_changed', handleVaultChanged);
    return () => {
      window.removeEventListener('airbridge_file_deleted', handleFileDeleted);
      window.removeEventListener('airbridge_vault_changed', handleVaultChanged);
    };
  }, [removeFilesOptimistically, scheduleRefresh]);

  return {
    files: vaultState.files,
    status: vaultState.status,
    error: vaultState.error,
    isRefreshing: vaultState.isRefreshing,
    removeFilesOptimistically,
    refreshFiles: scheduleRefresh,
    retryFiles,
  };
}
