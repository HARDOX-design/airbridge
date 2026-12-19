import { useState, useEffect, useRef, useCallback } from 'react';
import type { FilesArrivedEventDetail, UploadedFileItem } from './useWebSocket';
import type { TransferBatchZipInput, TransferDownloadInput } from '../utils/transferManager';

interface UseAutoSaveDropsOptions {
  myDeviceId: string;
  showToast: (msg: string) => void;
  enqueueDownload: (input: TransferDownloadInput) => string;
  enqueueBatchZipDownload: (input: TransferBatchZipInput) => string;
}

function readStoredBoolean(key: string, defaultValue = false): boolean {
  try {
    const val = localStorage.getItem(key);
    if (val === 'true') return true;
    if (val === 'false') return false;
    return defaultValue;
  } catch {
    return defaultValue;
  }
}

function formatBatchTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function extractRelativeVaultPath(file: UploadedFileItem): string {
  if (typeof file.relativePath === 'string' && file.relativePath.trim().length > 0) {
    return file.relativePath.trim();
  }
  if (typeof file.path === 'string' && file.path.includes('/api/files/')) {
    const rawSegment = file.path.split('/api/files/')[1]?.split('?')[0] || '';
    if (rawSegment) {
      return rawSegment
        .split('/')
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch {
            return part;
          }
        })
        .join('/');
    }
  }
  return file.name;
}

export function useAutoSaveDrops({
  myDeviceId,
  showToast,
  enqueueDownload,
  enqueueBatchZipDownload,
}: UseAutoSaveDropsOptions) {
  const [autoReceiveDrops, setAutoReceiveDrops] = useState<boolean>(() =>
    readStoredBoolean('airbridge_auto_receive')
  );
  const [mobileTurboParallel, setMobileTurboParallel] = useState<boolean>(() =>
    readStoredBoolean('airbridge_mobile_turbo', true)
  );

  // Refs guarantee the app-level listener always reads live settings & callbacks with zero stale closures
  const autoReceiveDropsRef = useRef(autoReceiveDrops);
  const mobileTurboParallelRef = useRef(mobileTurboParallel);
  const myDeviceIdRef = useRef(myDeviceId);
  const showToastRef = useRef(showToast);
  const enqueueDownloadRef = useRef(enqueueDownload);
  const enqueueBatchZipDownloadRef = useRef(enqueueBatchZipDownload);

  useEffect(() => {
    autoReceiveDropsRef.current = autoReceiveDrops;
    mobileTurboParallelRef.current = mobileTurboParallel;
    myDeviceIdRef.current = myDeviceId;
    showToastRef.current = showToast;
    enqueueDownloadRef.current = enqueueDownload;
    enqueueBatchZipDownloadRef.current = enqueueBatchZipDownload;
  }, [
    autoReceiveDrops,
    mobileTurboParallel,
    myDeviceId,
    showToast,
    enqueueDownload,
    enqueueBatchZipDownload,
  ]);

  const toggleAutoReceiveDrops = useCallback(() => {
    const next = !autoReceiveDropsRef.current;
    autoReceiveDropsRef.current = next;
    setAutoReceiveDrops(next);
    try {
      localStorage.setItem('airbridge_auto_receive', next ? 'true' : 'false');
    } catch {}
    showToastRef.current(
      next ? 'Auto-Save ON: incoming drops download automatically' : 'Auto-Save OFF'
    );
  }, []);

  const toggleMobileTurboParallel = useCallback(() => {
    const next = !mobileTurboParallelRef.current;
    mobileTurboParallelRef.current = next;
    setMobileTurboParallel(next);
    try {
      localStorage.setItem('airbridge_mobile_turbo', next ? 'true' : 'false');
    } catch {}
    showToastRef.current(
      next
        ? 'Fast downloads enabled: using parallel connections'
        : 'Browser download enabled: using your browser download manager'
    );
  }, []);

  useEffect(() => {
    const onFilesArrived = (ev: Event) => {
      if (!autoReceiveDropsRef.current) return;

      const detail = (ev as CustomEvent<FilesArrivedEventDetail>).detail;
      const arrived = Array.isArray(detail?.files) ? detail.files : [];
      if (arrived.length === 0) return;

      if (detail?.isSelfUpload) return;
      if (detail?.senderDeviceId && myDeviceIdRef.current && detail.senderDeviceId === myDeviceIdRef.current) {
        return;
      }

      const eligible = arrived.filter(
        (f): f is UploadedFileItem =>
          Boolean(f && typeof f.path === 'string' && f.path.length > 0 && typeof f.name === 'string' && f.name.length > 0)
      );
      if (eligible.length === 0) return;

      if (eligible.length === 1) {
        const file = eligible[0];
        enqueueDownloadRef.current({
          path: file.path,
          filename: file.name,
          fileSize: file.size,
          trackingKey: file.name,
          mobileTurboParallel: mobileTurboParallelRef.current,
        });
      } else {
        const relativePaths = eligible.map(extractRelativeVaultPath).filter(Boolean);
        if (relativePaths.length === 0) return;
        const archiveFilename = `AirBridge_Drop_${formatBatchTimestamp(new Date())}.zip`;
        const totalBytes = eligible.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
        enqueueBatchZipDownloadRef.current({
          relativePaths,
          filename: archiveFilename,
          estimatedBytes: totalBytes,
        });
      }
    };

    window.addEventListener('airbridge_files_arrived', onFilesArrived);
    return () => window.removeEventListener('airbridge_files_arrived', onFilesArrived);
  }, []);

  return {
    autoReceiveDrops,
    toggleAutoReceiveDrops,
    mobileTurboParallel,
    toggleMobileTurboParallel,
  };
}
