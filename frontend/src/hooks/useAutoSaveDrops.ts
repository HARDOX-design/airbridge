import { useState, useEffect, useRef, useCallback } from 'react';
import type { FilesArrivedEventDetail, UploadedFileItem } from './useWebSocket';
import type { TransferTimingRecord } from '../components/FileTransfer';
import {
  downloadBatchZipSafely,
  downloadFileSafely,
  getMobileSaveHint,
  isMobileDevice,
  type DownloadStats,
} from '../utils/download';
import { formatDurationMs } from '../utils/formatDuration';

interface ProgressTracker {
  start: () => void;
  update: (percent: number) => void;
  complete: (message: string) => void;
  fail: (message: string) => void;
}

interface UseAutoSaveDropsOptions {
  myDeviceId: string;
  showToast: (msg: string) => void;
  onRecordTiming?: (name: string, timing: TransferTimingRecord) => void;
  createProgressTracker?: (kind: 'upload' | 'download', label: string) => ProgressTracker;
}

function readStoredBoolean(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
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
  onRecordTiming,
  createProgressTracker,
}: UseAutoSaveDropsOptions) {
  const [autoReceiveDrops, setAutoReceiveDrops] = useState<boolean>(() =>
    readStoredBoolean('airbridge_auto_receive')
  );
  const [mobileTurboParallel, setMobileTurboParallel] = useState<boolean>(() =>
    readStoredBoolean('airbridge_mobile_turbo')
  );

  // Refs guarantee the app-level listener always reads live settings & callbacks with zero stale closures
  const autoReceiveDropsRef = useRef(autoReceiveDrops);
  const mobileTurboParallelRef = useRef(mobileTurboParallel);
  const myDeviceIdRef = useRef(myDeviceId);
  const showToastRef = useRef(showToast);
  const onRecordTimingRef = useRef(onRecordTiming);
  const createProgressTrackerRef = useRef(createProgressTracker);

  useEffect(() => {
    autoReceiveDropsRef.current = autoReceiveDrops;
    mobileTurboParallelRef.current = mobileTurboParallel;
    myDeviceIdRef.current = myDeviceId;
    showToastRef.current = showToast;
    onRecordTimingRef.current = onRecordTiming;
    createProgressTrackerRef.current = createProgressTracker;
  }, [
    autoReceiveDrops,
    mobileTurboParallel,
    myDeviceId,
    showToast,
    onRecordTiming,
    createProgressTracker,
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
        ? 'Turbo 4x ON: parallel chunks for 2-128 MB files'
        : 'Turbo OFF: OS Download Manager (recommended on HTTP)'
    );
  }, []);

  useEffect(() => {
    const isMobile = isMobileDevice();
    const mobileSaveHint = getMobileSaveHint();

    const downloadSingleAutoDrop = async (file: UploadedFileItem) => {
      const tracker = createProgressTrackerRef.current?.('download', file.name);
      tracker?.start();
      showToastRef.current(`Auto-saving ${file.name}...`);
      try {
        let statsSummary: DownloadStats | null = null;
        const success = await downloadFileSafely(
          file.path,
          file.name,
          file.size,
          (info) => {
            tracker?.update(info.percent);
          },
          (stats) => {
            statsSummary = stats;
          },
          { mobileTurboParallel: mobileTurboParallelRef.current }
        );

        const captured = statsSummary as DownloadStats | null;
        if (success && captured && captured.mode !== 'native') {
          const rec: TransferTimingRecord = {
            kind: 'download',
            durationMs: captured.durationMs,
            speedMBs: captured.avgSpeedMBs,
          };
          onRecordTimingRef.current?.(file.name, rec);
          const timeStr = formatDurationMs(captured.durationMs);
          const speedStr = captured.avgSpeedMBs ? ` (${captured.avgSpeedMBs} MB/s)` : '';
          const locationNote = isMobile ? ` -> ${captured.saveHint || mobileSaveHint}` : '';
          const completeMessage = `Saved ${file.name} in ${timeStr}${speedStr}${locationNote}`;
          tracker?.complete(completeMessage);
          showToastRef.current(completeMessage);
        } else if (success) {
          const hint = captured?.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
          const startedMsg = isMobile
            ? `Downloading ${file.name} -> ${hint}`
            : `Download started -> check ${hint}`;
          tracker?.complete(startedMsg);
          showToastRef.current(startedMsg);
        } else {
          tracker?.complete('Download started');
          showToastRef.current('Download started');
        }
      } catch {
        tracker?.fail('Auto-save download error');
        showToastRef.current('Auto-save download error');
      }
    };

    const downloadBatchAutoDrop = async (files: UploadedFileItem[]) => {
      const relativePaths = files.map(extractRelativeVaultPath).filter(Boolean);
      if (relativePaths.length === 0) return;

      const archiveFilename = `AirBridge_Drop_${formatBatchTimestamp(new Date())}.zip`;
      const totalBytes = files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      const tracker = createProgressTrackerRef.current?.('download', archiveFilename);
      tracker?.start();
      showToastRef.current(`Auto-saving ${files.length} files as ${archiveFilename}...`);
      try {
        let statsSummary: DownloadStats | null = null;
        const success = await downloadBatchZipSafely(
          relativePaths,
          archiveFilename,
          totalBytes,
          (stats) => {
            statsSummary = stats;
          }
        );

        const captured = statsSummary as DownloadStats | null;
        if (success) {
          if (captured) {
            onRecordTimingRef.current?.(archiveFilename, {
              kind: 'download',
              durationMs: captured.durationMs,
              speedMBs: captured.avgSpeedMBs,
            });
          }
          const hint = captured?.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
          const msg = `Saved ${files.length} files (${archiveFilename}) -> ${hint}`;
          tracker?.complete(msg);
          showToastRef.current(msg);
        } else {
          tracker?.fail('Auto-save batch download failed');
          showToastRef.current('Auto-save batch download failed');
        }
      } catch {
        tracker?.fail('Auto-save batch download error');
        showToastRef.current('Auto-save batch download error');
      }
    };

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
        void downloadSingleAutoDrop(eligible[0]);
      } else {
        void downloadBatchAutoDrop(eligible);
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
