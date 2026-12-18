import React, { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import {
  createTransferManager,
  type TransferBatchZipInput,
  type TransferDownloadInput,
  type TransferJob,
  type TransferManager,
  type TransferManagerCallbacks,
  type TransferManagerSnapshot,
  type TransferUploadInput,
} from '../utils/transferManager';

interface TransferManagerContextValue extends TransferManagerSnapshot {
  enqueueUpload: (input: TransferUploadInput) => string;
  enqueueDownload: (input: TransferDownloadInput) => string;
  enqueueBatchZipDownload: (input: TransferBatchZipInput) => string;
  cancelTransfer: (id: string) => void;
  retryTransfer: (id: string) => void;
  dismissTransfer: (id: string) => void;
  clearCompleted: () => void;
  setCallbacks: (callbacks: TransferManagerCallbacks) => void;
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
}

const TransferManagerContext = createContext<TransferManagerContextValue | null>(null);

interface TransferManagerProviderProps {
  callbacks?: TransferManagerCallbacks;
  children: React.ReactNode;
}

export const TransferManagerProvider: React.FC<TransferManagerProviderProps> = ({
  callbacks,
  children,
}) => {
  const [manager] = useState<TransferManager>(() => createTransferManager({ callbacks }));

  useEffect(() => {
    if (callbacks) {
      manager.setCallbacks(callbacks);
    }
  }, [manager, callbacks]);

  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getSnapshot);

  const getActiveDownloadForKey = (trackingKey: string): TransferJob | undefined => {
    return snapshot.jobs.find(
      (job) =>
        job.kind === 'download' &&
        job.trackingKey === trackingKey &&
        (job.status === 'active' || job.status === 'queued')
    );
  };

  const value: TransferManagerContextValue = {
    ...snapshot,
    enqueueUpload: manager.enqueueUpload,
    enqueueDownload: manager.enqueueDownload,
    enqueueBatchZipDownload: manager.enqueueBatchZipDownload,
    cancelTransfer: manager.cancelTransfer,
    retryTransfer: manager.retryTransfer,
    dismissTransfer: manager.dismissTransfer,
    clearCompleted: manager.clearCompleted,
    setCallbacks: manager.setCallbacks,
    getActiveDownloadForKey,
  };

  return (
    <TransferManagerContext.Provider value={value}>
      {children}
    </TransferManagerContext.Provider>
  );
};

export function useTransferManager(): TransferManagerContextValue {
  const ctx = useContext(TransferManagerContext);
  if (!ctx) {
    throw new Error('useTransferManager must be used within a TransferManagerProvider');
  }
  return ctx;
}
