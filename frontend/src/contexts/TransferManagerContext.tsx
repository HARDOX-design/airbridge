import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { TransferManagerCallbacks } from '../utils/transferManager';
import {
  createLazyTransferManager,
  type LazyTransferManager,
} from '../utils/lazyTransferManager';
import {
  createTransferManagerStore,
  TransferManagerContext,
  TransferManagerStoreContext,
  type TransferManagerContextValue,
  type TransferManagerStore,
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

  const store = useMemo<TransferManagerStore>(
    () => createTransferManagerStore(manager),
    [manager]
  );

  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );

  const value = useMemo<TransferManagerContextValue>(
    () => ({
      ...snapshot,
      enqueueUpload: store.enqueueUpload,
      enqueueDownload: store.enqueueDownload,
      enqueueBatchZipDownload: store.enqueueBatchZipDownload,
      recordCompletedDownload: store.recordCompletedDownload,
      pauseTransfer: store.pauseTransfer,
      resumeTransfer: store.resumeTransfer,
      cancelTransfer: store.cancelTransfer,
      retryTransfer: store.retryTransfer,
      retryTransferFile: store.retryTransferFile,
      skipTransferFile: store.skipTransferFile,
      redownloadTransfer: store.redownloadTransfer,
      dismissTransfer: store.dismissTransfer,
      clearCompleted: store.clearCompleted,
      setCallbacks: store.setCallbacks,
      getActiveDownloadForKey: store.getActiveDownloadForKey,
    }),
    [snapshot, store]
  );

  return (
    <TransferManagerStoreContext value={store}>
      <TransferManagerContext value={value}>
        {children}
      </TransferManagerContext>
    </TransferManagerStoreContext>
  );
};
