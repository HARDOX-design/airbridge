import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TICKET_AUTO_REFRESH_LEAD_MS,
  computeAutoRefreshDelayMs,
  computeRemainingSeconds,
  derivePairingTicketStatus,
  mintJoinTicket,
  type PairingTicketStatus,
} from '../utils/pairing';

export interface UsePairingTicketOptions {
  enabled: boolean;
  resetKey?: string;
}

export interface UsePairingTicketResult {
  joinTicket: string;
  loadingTicket: boolean;
  status: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
  autoRefreshCount: number;
  refreshJoinTicket: () => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function usePairingTicket({
  enabled,
  resetKey = '',
}: UsePairingTicketOptions): UsePairingTicketResult {
  const syncKey = enabled ? resetKey : null;
  const [joinTicket, setJoinTicket] = useState('');
  const [loadingTicket, setLoadingTicket] = useState(enabled);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [ttlMs, setTtlMs] = useState<number | undefined>(undefined);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [autoRefreshCount, setAutoRefreshCount] = useState(0);
  const [prevSyncKey, setPrevSyncKey] = useState<string | null>(syncKey);

  const controllerRef = useRef<AbortController | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const ticketRef = useRef<string>('');
  const expiresAtRef = useRef<number | null>(null);
  const ttlMsRef = useRef<number | undefined>(undefined);
  const errorRef = useRef<string | null>(null);
  const loadingRef = useRef<boolean>(enabled);

  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (syncKey === null) {
      setJoinTicket('');
      setExpiresAt(null);
      setTtlMs(undefined);
      setRemainingSeconds(0);
      setError(null);
      setAutoRefreshCount(0);
      setLoadingTicket(false);
    } else {
      setJoinTicket('');
      setExpiresAt(null);
      setTtlMs(undefined);
      setRemainingSeconds(0);
      setError(null);
      setAutoRefreshCount(0);
      setLoadingTicket(true);
    }
  }

  useEffect(() => {
    ticketRef.current = joinTicket;
    expiresAtRef.current = expiresAt;
    ttlMsRef.current = ttlMs;
    errorRef.current = error;
    loadingRef.current = loadingTicket;
  }, [joinTicket, expiresAt, ttlMs, error, loadingTicket]);

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const fetchTicket = useCallback(async (source: 'manual' | 'auto' = 'manual') => {
    if (!enabled) {
      clearRefreshTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      ticketRef.current = '';
      setJoinTicket('');
      setExpiresAt(null);
      setTtlMs(undefined);
      setRemainingSeconds(0);
      setError(null);
      setAutoRefreshCount(0);
      setLoadingTicket(false);
      return;
    }

    const hadActiveTicket = Boolean(ticketRef.current);
    clearRefreshTimer();
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    loadingRef.current = true;
    setLoadingTicket(true);
    setError(null);

    const result = await mintJoinTicket(controller.signal);
    if (controller.signal.aborted || controllerRef.current !== controller) {
      return;
    }

    loadingRef.current = false;
    setLoadingTicket(false);

    if (result.ok) {
      ticketRef.current = result.ticket;
      expiresAtRef.current = result.expiresAt;
      ttlMsRef.current = result.expiresInMs;
      errorRef.current = null;
      setJoinTicket(result.ticket);
      setExpiresAt(result.expiresAt);
      setTtlMs(result.expiresInMs);
      setRemainingSeconds(computeRemainingSeconds(result.expiresAt));
      setError(null);
      if (source === 'auto' && hadActiveTicket) {
        setAutoRefreshCount((count) => count + 1);
      }
    } else {
      ticketRef.current = '';
      expiresAtRef.current = null;
      ttlMsRef.current = undefined;
      errorRef.current = result.error;
      setJoinTicket('');
      setExpiresAt(null);
      setTtlMs(undefined);
      setRemainingSeconds(0);
      setError(result.error);
    }
  }, [clearRefreshTimer, enabled]);

  const refreshJoinTicket = useCallback(() => fetchTicket('manual'), [fetchTicket]);

  // Initial fetch and resetKey-triggered fetch
  useEffect(() => {
    if (!enabled) {
      clearRefreshTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      return;
    }

    clearRefreshTimer();
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    loadingRef.current = true;

    void mintJoinTicket(controller.signal).then((result) => {
      if (controller.signal.aborted || controllerRef.current !== controller) {
        return;
      }
      loadingRef.current = false;
      setLoadingTicket(false);
      if (result.ok) {
        ticketRef.current = result.ticket;
        expiresAtRef.current = result.expiresAt;
        ttlMsRef.current = result.expiresInMs;
        errorRef.current = null;
        setJoinTicket(result.ticket);
        setExpiresAt(result.expiresAt);
        setTtlMs(result.expiresInMs);
        setRemainingSeconds(computeRemainingSeconds(result.expiresAt));
        setError(null);
      } else {
        ticketRef.current = '';
        expiresAtRef.current = null;
        ttlMsRef.current = undefined;
        errorRef.current = result.error;
        setJoinTicket('');
        setExpiresAt(null);
        setTtlMs(undefined);
        setRemainingSeconds(0);
        setError(result.error);
      }
    });

    return () => {
      clearRefreshTimer();
      controller.abort();
      if (controllerRef.current && controllerRef.current !== controller) {
        controllerRef.current.abort();
      }
      controllerRef.current = null;
    };
  }, [clearRefreshTimer, enabled, resetKey]);

  // Live 1-second countdown ticker while a valid expiry timestamp is active
  useEffect(() => {
    if (!enabled || expiresAt === null) {
      return;
    }

    const tick = () => {
      const next = computeRemainingSeconds(expiresAt);
      setRemainingSeconds(next);
    };

    const intervalId = globalThis.setInterval(() => {
      tick();
    }, 1000);

    return () => {
      globalThis.clearInterval(intervalId);
    };
  }, [enabled, expiresAt]);

  // Background auto-refresh (30s before expiry) + visibilitychange pause/resume
  useEffect(() => {
    if (!enabled) {
      clearRefreshTimer();
      return;
    }

    const scheduleAutoRefresh = () => {
      clearRefreshTimer();
      if (isDocumentHidden()) return;
      if (errorRef.current || expiresAtRef.current === null) return;

      const delay = computeAutoRefreshDelayMs(
        expiresAtRef.current,
        Date.now(),
        TICKET_AUTO_REFRESH_LEAD_MS,
        ttlMsRef.current
      );
      if (delay === null) return;

      refreshTimerRef.current = globalThis.setTimeout(() => {
        refreshTimerRef.current = null;
        if (!isDocumentHidden() && !errorRef.current) {
          void fetchTicket('auto');
        }
      }, delay);
    };

    scheduleAutoRefresh();

    const handleVisibilityChange = () => {
      if (isDocumentHidden()) {
        clearRefreshTimer();
        return;
      }

      const currentExpiresAt = expiresAtRef.current;
      if (currentExpiresAt !== null) {
        setRemainingSeconds(computeRemainingSeconds(currentExpiresAt));
      }

      const delay = computeAutoRefreshDelayMs(
        currentExpiresAt,
        Date.now(),
        TICKET_AUTO_REFRESH_LEAD_MS,
        ttlMsRef.current
      );

      if (errorRef.current || (currentExpiresAt === null && !loadingRef.current) || (delay !== null && delay <= 0)) {
        void fetchTicket(delay !== null && delay <= 0 && currentExpiresAt !== null ? 'auto' : 'manual');
      } else {
        scheduleAutoRefresh();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      clearRefreshTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [clearRefreshTimer, enabled, error, expiresAt, fetchTicket, ttlMs]);

  const status = derivePairingTicketStatus({
    enabled,
    loading: loadingTicket,
    ticket: joinTicket,
    expiresAt,
    remainingSeconds,
    error,
  });

  return {
    joinTicket,
    loadingTicket,
    status,
    expiresAt,
    remainingSeconds,
    error,
    autoRefreshCount,
    refreshJoinTicket,
  };
}
