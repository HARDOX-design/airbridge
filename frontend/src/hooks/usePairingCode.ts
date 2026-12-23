import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TICKET_AUTO_REFRESH_LEAD_MS,
  computeAutoRefreshDelayMs,
  computeRemainingSeconds,
  derivePairingTicketStatus,
  mintPairingCode,
  type PairingTicketStatus,
} from '../utils/pairing';

export interface UsePairingCodeOptions {
  enabled: boolean;
  resetKey?: string;
  consumedVersion?: number;
}

export interface UsePairingCodeResult {
  pairingCode: string;
  loadingCode: boolean;
  status: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
  autoRefreshCount: number;
  refreshPairingCode: () => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function usePairingCode({
  enabled,
  resetKey = '',
  consumedVersion = 0,
}: UsePairingCodeOptions): UsePairingCodeResult {
  const syncKey = enabled ? resetKey : null;
  const [pairingCode, setPairingCode] = useState('');
  const [loadingCode, setLoadingCode] = useState(enabled);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [ttlMs, setTtlMs] = useState<number | undefined>(undefined);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [autoRefreshCount, setAutoRefreshCount] = useState(0);
  const [prevSyncKey, setPrevSyncKey] = useState<string | null>(syncKey);

  const controllerRef = useRef<AbortController | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const codeRef = useRef<string>('');
  const lastConsumedVersionRef = useRef<number>(consumedVersion);
  const expiresAtRef = useRef<number | null>(null);
  const ttlMsRef = useRef<number | undefined>(undefined);
  const errorRef = useRef<string | null>(null);
  const loadingRef = useRef<boolean>(enabled);

  const resetCodeState = useCallback((loading: boolean) => {
    setPairingCode('');
    setExpiresAt(null);
    setTtlMs(undefined);
    setRemainingSeconds(0);
    setError(null);
    setAutoRefreshCount(0);
    setLoadingCode(loading);
  }, []);

  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    resetCodeState(syncKey !== null);
  }

  useEffect(() => {
    codeRef.current = pairingCode;
    expiresAtRef.current = expiresAt;
    ttlMsRef.current = ttlMs;
    errorRef.current = error;
    loadingRef.current = loadingCode;
  }, [pairingCode, expiresAt, ttlMs, error, loadingCode]);

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const startCodeMint = useCallback((force: boolean = false, source: 'manual' | 'auto' = 'manual'): {
    controller: AbortController;
    promise: Promise<void>;
  } => {
    const hadActiveCode = Boolean(codeRef.current);
    clearRefreshTimer();
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    loadingRef.current = true;

    const promise = mintPairingCode({ force, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || controllerRef.current !== controller) {
        return;
      }

      loadingRef.current = false;
      setLoadingCode(false);

      if (result.ok) {
        codeRef.current = result.code;
        expiresAtRef.current = result.expiresAt;
        ttlMsRef.current = result.expiresInMs;
        errorRef.current = null;
        setPairingCode(result.code);
        setExpiresAt(result.expiresAt);
        setTtlMs(result.expiresInMs);
        setRemainingSeconds(computeRemainingSeconds(result.expiresAt));
        setError(null);
        if (source === 'auto' && hadActiveCode) {
          setAutoRefreshCount((count) => count + 1);
        }
      } else {
        codeRef.current = '';
        expiresAtRef.current = null;
        ttlMsRef.current = undefined;
        errorRef.current = result.error;
        setPairingCode('');
        setExpiresAt(null);
        setTtlMs(undefined);
        setRemainingSeconds(0);
        setError(result.error);
      }
    });

    return { controller, promise };
  }, [clearRefreshTimer]);

  const fetchCode = useCallback(async (force: boolean = false) => {
    if (!enabled) {
      clearRefreshTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      resetCodeState(false);
      return;
    }

    setLoadingCode(true);
    setError(null);
    const { promise } = startCodeMint(force);
    await promise;
  }, [clearRefreshTimer, enabled, resetCodeState, startCodeMint]);

  const refreshPairingCode = useCallback(() => fetchCode(true), [fetchCode]);

  useEffect(() => {
    if (!enabled) {
      clearRefreshTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      return;
    }

    const { controller } = startCodeMint(false);

    return () => {
      clearRefreshTimer();
      controller.abort();
      if (controllerRef.current && controllerRef.current !== controller) {
        controllerRef.current.abort();
      }
      controllerRef.current = null;
    };
  }, [clearRefreshTimer, enabled, resetKey, startCodeMint]);

  useEffect(() => {
    if (consumedVersion === lastConsumedVersionRef.current) {
      return;
    }
    lastConsumedVersionRef.current = consumedVersion;
    if (!enabled || consumedVersion <= 0) {
      return;
    }
    startCodeMint(true, 'auto');
  }, [consumedVersion, enabled, startCodeMint]);

  useEffect(() => {
    if (!enabled || expiresAt === null) {
      return;
    }

    const intervalId = globalThis.setInterval(() => {
      setRemainingSeconds(computeRemainingSeconds(expiresAt));
    }, 1000);

    return () => {
      globalThis.clearInterval(intervalId);
    };
  }, [enabled, expiresAt]);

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
          void fetchCode(true);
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
        void fetchCode(delay !== null && delay <= 0 && currentExpiresAt !== null);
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
  }, [clearRefreshTimer, enabled, error, expiresAt, fetchCode, ttlMs]);

  const status = derivePairingTicketStatus({
    enabled,
    loading: loadingCode,
    ticket: pairingCode,
    expiresAt,
    remainingSeconds,
    error,
  });

  return {
    pairingCode,
    loadingCode,
    status,
    expiresAt,
    remainingSeconds,
    error,
    autoRefreshCount,
    refreshPairingCode,
  };
}
