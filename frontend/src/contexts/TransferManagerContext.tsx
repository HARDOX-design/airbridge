import React, { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  TransferJob,
  TransferManagerCallbacks,
} from '../utils/transferManager';
import {
  createLazyTransferManager,
  type LazyTransferManager,
} from '../utils/lazyTransferManager';
import {
  TransferManagerContext,
  type TransferManagerContextValue,
} from '../hooks/useTransferManager';

interface TransferManagerProviderProps {
  callbacks?: TransferManagerCallbacks;
  children: React.ReactNode;
}

export const TransferManagerProvider: React.FC<TransferManagerProviderProps> = ({
  callbacks,
  children,
}) => {
  const [manager] = useState<LazyTransferManager>(() =>
    createLazyTransferManager({ callbacks })
  );

  useEffect(() => {
    if (callbacks) {
      manager.setCallbacks(callbacks);
    }
  }, [manager, callbacks]);

  useEffect(() => manager.attach(), [manager]);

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
    recordCompletedDownload: manager.recordCompletedDownload,
    pauseTransfer: manager.pauseTransfer,
    resumeTransfer: manager.resumeTransfer,
    cancelTransfer: manager.cancelTransfer,
    retryTransfer: manager.retryTransfer,
    retryTransferFile: manager.retryTransferFile,
    skipTransferFile: manager.skipTransferFile,
    redownloadTransfer: manager.redownloadTransfer,
    dismissTransfer: manager.dismissTransfer,
    clearCompleted: manager.clearCompleted,
    setCallbacks: manager.setCallbacks,
    getActiveDownloadForKey,
  };

  return (
    <TransferManagerContext value={value}>
      {children}
    </TransferManagerContext>
  );
};
