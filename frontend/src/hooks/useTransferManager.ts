import { createContext, useContext } from 'react';
import type {
  TransferBatchZipInput,
  TransferCompletedDownloadInput,
  TransferDownloadInput,
  TransferJob,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
  TransferUploadInput,
} from '../utils/transferManager';

export interface TransferManagerContextValue extends TransferManagerSnapshot {
  enqueueUpload: (input: TransferUploadInput) => string;
  enqueueDownload: (input: TransferDownloadInput) => string;
  enqueueBatchZipDownload: (input: TransferBatchZipInput) => string;
  recordCompletedDownload: (input: TransferCompletedDownloadInput) => string;
  pauseTransfer: (id: string) => void;
  resumeTransfer: (id: string) => void;
  cancelTransfer: (id: string) => void;
  retryTransfer: (id: string) => void;
  retryTransferFile: (jobId: string, fileKey: string) => void;
  skipTransferFile: (jobId: string, fileKey: string) => void;
  redownloadTransfer: (id: string) => void;
  dismissTransfer: (id: string) => void;
  clearCompleted: () => void;
  setCallbacks: (callbacks: TransferManagerCallbacks) => void;
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
}

export const TransferManagerContext = createContext<TransferManagerContextValue | null>(null);

export function useTransferManager(): TransferManagerContextValue {
  const ctx = useContext(TransferManagerContext);
  if (!ctx) {
    throw new Error('useTransferManager must be used within a TransferManagerProvider');
  }
  return ctx;
}
