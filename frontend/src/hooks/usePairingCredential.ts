import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TICKET_AUTO_REFRESH_LEAD_MS,
  computeAutoRefreshDelayMs,
  computeRemainingSeconds,
  derivePairingTicketStatus,
  type PairingTicketStatus,
} from '../utils/pairing';

export interface MintPairingCredentialParams {
  force: boolean;
  signal: AbortSignal;
}

export interface MintPairingCredentialSuccess {
  ok: true;
  value: string;
  expiresInMs: number;
  expiresAt: number;
  error?: null;
}

export interface MintPairingCredentialFailure {
  ok: false;
  value: '';
  expiresInMs: 0;
  expiresAt: null;
  error: string;
  aborted?: boolean;
}

export type MintPairingCredentialResult =
  | MintPairingCredentialSuccess
  | MintPairingCredentialFailure;

export interface UsePairingCredentialOptions {
  enabled: boolean;
  resetKey?: string;
  consumedVersion?: number;
  mint: (params: MintPairingCredentialParams) => Promise<MintPairingCredentialResult>;
}

export interface UsePairingCredentialResult {
  value: string;
  loading: boolean;
  status: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
  autoRefreshCount: number;
  refresh: () => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function usePairingCredential({
  enabled,
  resetKey = '',
  consumedVersion = 0,
  mint,
}: UsePairingCredentialOptions): UsePairingCredentialResult {
  const syncKey = enabled ? resetKey : null;
  const [value, setValue] = useState('');
  const [loading, setLoading] = useState(enabled);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [ttlMs, setTtlMs] = useState<number | undefined>(undefined);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [autoRefreshCount, setAutoRefreshCount] = useState(0);
  const [prevSyncKey, setPrevSyncKey] = useState<string | null>(syncKey);

  const controllerRef = useRef<AbortController | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const valueRef = useRef<string>('');
  const lastConsumedVersionRef = useRef<number>(consumedVersion);
  const expiresAtRef = useRef<number | null>(null);
  const ttlMsRef = useRef<number | undefined>(undefined);
  const errorRef = useRef<string | null>(null);
  const loadingRef = useRef<boolean>(enabled);

  const resetCredentialState = useCallback((nextLoading: boolean) => {
    setValue('');
    setExpiresAt(null);
    setTtlMs(undefined);
    setRemainingSeconds(0);
    setError(null);
    setAutoRefreshCount(0);
    setLoading(nextLoading);
  }, []);

  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    resetCredentialState(syncKey !== null);
  }

  useEffect(() => {
    valueRef.current = value;
    expiresAtRef.current = expiresAt;
    ttlMsRef.current = ttlMs;
    errorRef.current = error;
    loadingRef.current = loading;
  }, [value, expiresAt, ttlMs, error, loading]);

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const startCredentialMint = useCallback(
    (
      force: boolean = false,
      source: 'manual' | 'auto' = 'manual'
    ): {
      controller: AbortController;
      promise: Promise<void>;
    } => {
      const hadActiveValue = Boolean(valueRef.current);
      clearRefreshTimer();
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      loadingRef.current = true;

      const promise = mint({ force, signal: controller.signal }).then((result) => {
        if (controller.signal.aborted || controllerRef.current !== controller) {
          return;
        }

        loadingRef.current = false;
        setLoading(false);

        if (result.ok) {
          valueRef.current = result.value;
          expiresAtRef.current = result.expiresAt;
          ttlMsRef.current = result.expiresInMs;
          errorRef.current = null;
          setValue(result.value);
          setExpiresAt(result.expiresAt);
          setTtlMs(result.expiresInMs);
          setRemainingSeconds(computeRemainingSeconds(result.expiresAt));
          setError(null);
          if (source === 'auto' && hadActiveValue) {
            setAutoRefreshCount((count) => count + 1);
          }
        } else {
          valueRef.current = '';
          expiresAtRef.current = null;
          ttlMsRef.current = undefined;
          errorRef.current = result.error;
          setValue('');
          setExpiresAt(null);
          setTtlMs(undefined);
          setRemainingSeconds(0);
          setError(result.error);
        }
      });

      return { controller, promise };
    },
    [clearRefreshTimer, mint]
  );

  const fetchCredential = useCallback(
    async (force: boolean = false, source: 'manual' | 'auto' = 'manual') => {
      if (!enabled) {
        clearRefreshTimer();
        controllerRef.current?.abort();
        controllerRef.current = null;
        valueRef.current = '';
        resetCredentialState(false);
        return;
      }

      setLoading(true);
      setError(null);
      const { promise } = startCredentialMint(force, source);
      await promise;
    },
    [clearRefreshTimer, enabled, resetCredentialState, startCredentialMint]
  );

  const refresh = useCallback(() => fetchCredential(true, 'manual'), [fetchCredential]);

  // Initial fetch and resetKey-triggered fetch
  useEffect(() => {
    if (!enabled) {
      clearRefreshTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      return;
    }

    const { controller } = startCredentialMint(false, 'manual');

    return () => {
      clearRefreshTimer();
      controller.abort();
      if (controllerRef.current && controllerRef.current !== controller) {
        controllerRef.current.abort();
      }
      controllerRef.current = null;
    };
  }, [clearRefreshTimer, enabled, resetKey, startCredentialMint]);

  // Immediate rotation when host receives pairing_credential_consumed
  useEffect(() => {
    if (consumedVersion === lastConsumedVersionRef.current) {
      return;
    }
    lastConsumedVersionRef.current = consumedVersion;
    if (!enabled || consumedVersion <= 0) {
      return;
    }
    startCredentialMint(true, 'auto');
  }, [consumedVersion, enabled, startCredentialMint]);

  // Live 1-second countdown ticker while a valid expiry timestamp is active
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
          void fetchCredential(true, 'auto');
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

      if (
        errorRef.current ||
        (currentExpiresAt === null && !loadingRef.current) ||
        (delay !== null && delay <= 0)
      ) {
        const isExpiryAutoRefresh = delay !== null && delay <= 0 && currentExpiresAt !== null;
        void fetchCredential(isExpiryAutoRefresh, isExpiryAutoRefresh ? 'auto' : 'manual');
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
  }, [clearRefreshTimer, enabled, error, expiresAt, fetchCredential, ttlMs]);

  const status = derivePairingTicketStatus({
    enabled,
    loading,
    ticket: value,
    expiresAt,
    remainingSeconds,
    error,
  });

  return {
    value,
    loading,
    status,
    expiresAt,
    remainingSeconds,
    error,
    autoRefreshCount,
    refresh,
  };
}
