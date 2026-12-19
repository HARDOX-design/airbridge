import { useCallback, useEffect, useRef, useState } from 'react';
import { mintJoinTicket } from '../utils/pairing';

export interface UsePairingTicketOptions {
  enabled: boolean;
  resetKey?: string;
}

export interface UsePairingTicketResult {
  joinTicket: string;
  loadingTicket: boolean;
  refreshJoinTicket: () => Promise<void>;
}

export function usePairingTicket({
  enabled,
  resetKey = '',
}: UsePairingTicketOptions): UsePairingTicketResult {
  const syncKey = enabled ? resetKey : null;
  const [joinTicket, setJoinTicket] = useState('');
  const [loadingTicket, setLoadingTicket] = useState(enabled);
  const [prevSyncKey, setPrevSyncKey] = useState<string | null>(syncKey);
  const controllerRef = useRef<AbortController | null>(null);

  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (syncKey === null) {
      setJoinTicket('');
      setLoadingTicket(false);
    } else {
      setLoadingTicket(true);
    }
  }

  useEffect(() => {
    if (!enabled) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    void mintJoinTicket(controller.signal).then((ticket) => {
      if (controller.signal.aborted || controllerRef.current !== controller) {
        return;
      }
      setJoinTicket(ticket);
      setLoadingTicket(false);
    });

    return () => {
      controller.abort();
      if (controllerRef.current && controllerRef.current !== controller) {
        controllerRef.current.abort();
      }
      controllerRef.current = null;
    };
  }, [enabled, resetKey]);

  const refreshJoinTicket = useCallback(async () => {
    if (!enabled) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      setJoinTicket('');
      setLoadingTicket(false);
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoadingTicket(true);

    const ticket = await mintJoinTicket(controller.signal);
    if (controller.signal.aborted || controllerRef.current !== controller) {
      return;
    }
    setJoinTicket(ticket);
    setLoadingTicket(false);
  }, [enabled]);

  return {
    joinTicket,
    loadingTicket,
    refreshJoinTicket,
  };
}
