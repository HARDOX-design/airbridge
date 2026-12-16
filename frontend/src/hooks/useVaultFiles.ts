import { useState, useEffect, useRef, useCallback } from 'react';
import { serverUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import type { UploadedFileItem } from './useWebSocket';

export interface VaultFileItem extends UploadedFileItem {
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

export function useVaultFiles(recentUploadedFiles: UploadedFileItem[]) {
  const [files, setFiles] = useState<VaultFileItem[]>(readCachedFiles);

  const isMountedRef = useRef(true);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pendingRefetchRef = useRef(false);

  const fetchFiles = useCallback((): Promise<void> => {
    const runFetch = (): Promise<void> => {
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return inFlightRef.current;
      }

      const request = (async () => {
        try {
          const headers = getAuthHeaders();
          const res = await fetch(serverUrl('/api/files'), { headers });
          if (res.ok) {
            const data = await res.json();
            const filesList: VaultFileItem[] = Array.isArray(data.files) ? data.files : [];
            persistCachedFiles(filesList);
            if (isMountedRef.current) {
              setFiles(filesList);
            }
          }
        } catch (e) {
          console.error('Failed to fetch files:', e);
        } finally {
          inFlightRef.current = null;
          if (pendingRefetchRef.current && isMountedRef.current) {
            pendingRefetchRef.current = false;
            if (debounceTimerRef.current) {
              clearTimeout(debounceTimerRef.current);
            }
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
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void fetchFiles();
    }, REFRESH_DEBOUNCE_MS);
  }, [fetchFiles]);

  const removeFilesOptimistically = useCallback((names: string | string[]) => {
    const targets = new Set(Array.isArray(names) ? names : [names]);
    if (targets.size === 0) return;
    setFiles((prev) => {
      const updated = prev.filter((f) => !targets.has(f.name));
      if (updated.length === prev.length) return prev;
      persistCachedFiles(updated);
      return updated;
    });
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // Coalesce initial mount and upload/delete updates to recentUploadedFiles
  useEffect(() => {
    scheduleRefresh();
  }, [recentUploadedFiles, scheduleRefresh]);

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
    files,
    removeFilesOptimistically,
    refreshFiles: scheduleRefresh,
  };
}
