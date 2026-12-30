import { serverUrl } from './serverUrl.ts';

export interface HostClipboardSyncState {
  paused: boolean;
  excludePasswords: boolean;
}

export const DEFAULT_HOST_CLIPBOARD_SYNC_POLICY: HostClipboardSyncState = {
  paused: false,
  excludePasswords: true,
};

export type HostClipboardSyncUpdateResult =
  | { ok: true; policy: HostClipboardSyncState }
  | { ok: false; error: string };

export type HostClipboardSyncFetchResult = HostClipboardSyncUpdateResult;

export type HostClipboardTimerHandle = ReturnType<typeof setTimeout>;

export interface HostClipboardWindowTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface HostClipboardDocumentTarget {
  hidden: boolean;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface HostClipboardPolicySnapshot {
  policy: HostClipboardSyncState;
  isUpdating: boolean;
  isRevalidating: boolean;
}

export interface HostClipboardPolicyControllerOptions {
  isHost: boolean;
  initialPolicy?: Partial<HostClipboardSyncState> | null;
  getHeaders: () => Record<string, string>;
  fetchPolicy?: (options?: {
    headers?: Record<string, string>;
  }) => Promise<HostClipboardSyncFetchResult>;
  patchPolicy?: (
    patch: Partial<HostClipboardSyncState>,
    options?: { headers?: Record<string, string> },
  ) => Promise<HostClipboardSyncUpdateResult>;
  focusDebounceMs?: number;
  focusCooldownMs?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, ms: number) => HostClipboardTimerHandle;
  clearTimeoutFn?: (id: HostClipboardTimerHandle) => void;
  windowTarget?: HostClipboardWindowTarget | null;
  documentTarget?: HostClipboardDocumentTarget | null;
}

export interface HostClipboardPolicyController {
  getSnapshot: () => HostClipboardPolicySnapshot;
  subscribe: (listener: () => void) => () => void;
  setHost: (isHost: boolean) => void;
  setGetHeaders: (getHeaders: () => Record<string, string>) => void;
  syncServerSeed: (seed?: Partial<HostClipboardSyncState> | null) => void;
  revalidate: (options?: { force?: boolean }) => Promise<HostClipboardSyncFetchResult | null>;
  updatePolicy: (
    patch: Partial<HostClipboardSyncState>,
  ) => Promise<HostClipboardSyncUpdateResult>;
  attachFocusListeners: () => () => void;
  dispose: () => void;
}

const DEFAULT_FOCUS_DEBOUNCE_MS = 200;
const DEFAULT_FOCUS_COOLDOWN_MS = 1500;

export function normalizeHostClipboardSyncPolicy(
  raw: unknown,
  fallback: HostClipboardSyncState = DEFAULT_HOST_CLIPBOARD_SYNC_POLICY,
): HostClipboardSyncState {
  if (!raw || typeof raw !== 'object') {
    return {
      paused: Boolean(fallback.paused),
      excludePasswords: fallback.excludePasswords !== false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const nested =
    obj.hostClipboardSync && typeof obj.hostClipboardSync === 'object'
      ? (obj.hostClipboardSync as Record<string, unknown>)
      : obj;

  const paused =
    typeof nested.paused === 'boolean'
      ? nested.paused
      : Boolean(fallback.paused);
  const excludePasswords =
    typeof nested.excludePasswords === 'boolean'
      ? nested.excludePasswords
      : fallback.excludePasswords !== false;

  return { paused, excludePasswords };
}

function extractErrorMessage(
  payload: Record<string, unknown> | null,
  fallback: string,
): string {
  if (payload && typeof payload.error === 'string' && payload.error.trim()) {
    return payload.error.trim();
  }
  return fallback;
}

export async function fetchHostClipboardSyncPolicy({
  fetchImpl = fetch,
  headers = {},
  signal,
}: {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  signal?: AbortSignal;
} = {}): Promise<HostClipboardSyncFetchResult> {
  try {
    const res = await fetchImpl(serverUrl('/api/clipboard/host-sync'), {
      method: 'GET',
      cache: 'no-store',
      headers: {
        ...headers,
      },
      signal,
    });

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        error: extractErrorMessage(payload, 'Failed to fetch host clipboard sync'),
      };
    }

    return {
      ok: true,
      policy: normalizeHostClipboardSyncPolicy(payload),
    };
  } catch (err) {
    const errorMessage =
      err instanceof Error && err.message
        ? err.message
        : 'Failed to fetch host clipboard sync';
    return { ok: false, error: errorMessage };
  }
}

export async function patchHostClipboardSyncPolicy(
  patch: Partial<HostClipboardSyncState>,
  {
    fetchImpl = fetch,
    headers = {},
  }: {
    fetchImpl?: typeof fetch;
    headers?: Record<string, string>;
  } = {},
): Promise<HostClipboardSyncUpdateResult> {
  try {
    const res = await fetchImpl(serverUrl('/api/clipboard/host-sync'), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(patch),
    });

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        error: extractErrorMessage(payload, 'Failed to update host clipboard sync'),
      };
    }

    const fallback: HostClipboardSyncState = {
      paused: Boolean(patch.paused),
      excludePasswords: patch.excludePasswords !== false,
    };

    return {
      ok: true,
      policy: normalizeHostClipboardSyncPolicy(payload, fallback),
    };
  } catch (err) {
    const errorMessage =
      err instanceof Error && err.message
        ? err.message
        : 'Failed to update host clipboard sync';
    return { ok: false, error: errorMessage };
  }
}

export function createHostClipboardPolicyController(
  options: HostClipboardPolicyControllerOptions,
): HostClipboardPolicyController {
  let isHost = options.isHost;
  let getHeaders = options.getHeaders;
  const fetchPolicy =
    options.fetchPolicy ??
    ((opts?: { headers?: Record<string, string> }) => fetchHostClipboardSyncPolicy(opts));
  const patchPolicy =
    options.patchPolicy ??
    ((patch: Partial<HostClipboardSyncState>, opts?: { headers?: Record<string, string> }) =>
      patchHostClipboardSyncPolicy(patch, opts));
  const focusDebounceMs = Math.max(0, options.focusDebounceMs ?? DEFAULT_FOCUS_DEBOUNCE_MS);
  const focusCooldownMs = Math.max(0, options.focusCooldownMs ?? DEFAULT_FOCUS_COOLDOWN_MS);
  const now = options.now ?? (() => Date.now());
  const setTimeoutFn =
    options.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ?? ((id: HostClipboardTimerHandle) => clearTimeout(id));

  let snapshot: HostClipboardPolicySnapshot = {
    policy: normalizeHostClipboardSyncPolicy(
      options.initialPolicy ?? DEFAULT_HOST_CLIPBOARD_SYNC_POLICY,
    ),
    isUpdating: false,
    isRevalidating: false,
  };

  let disposed = false;
  let mutationSeq = 0;
  let inFlightRevalidate: Promise<HostClipboardSyncFetchResult | null> | null = null;
  let focusDebounceTimer: HostClipboardTimerHandle | null = null;
  let lastFocusRevalidateAt = -Infinity;
  let lastSeedKey = options.initialPolicy
    ? `${Boolean(options.initialPolicy.paused)}:${options.initialPolicy.excludePasswords !== false}`
    : '';
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setSnapshot = (next: HostClipboardPolicySnapshot) => {
    if (
      snapshot.policy.paused === next.policy.paused &&
      snapshot.policy.excludePasswords === next.policy.excludePasswords &&
      snapshot.isUpdating === next.isUpdating &&
      snapshot.isRevalidating === next.isRevalidating
    ) {
      return;
    }
    snapshot = next;
    emit();
  };

  const clearFocusTimer = () => {
    if (focusDebounceTimer !== null) {
      clearTimeoutFn(focusDebounceTimer);
      focusDebounceTimer = null;
    }
  };

  const revalidate = async ({
    force = false,
  }: {
    force?: boolean;
  } = {}): Promise<HostClipboardSyncFetchResult | null> => {
    if (disposed || !isHost) return null;

    if (!force) {
      const elapsed = now() - lastFocusRevalidateAt;
      if (elapsed < focusCooldownMs) {
        return null;
      }
      lastFocusRevalidateAt = now();
    } else {
      lastFocusRevalidateAt = now();
    }

    if (inFlightRevalidate) {
      return inFlightRevalidate;
    }

    const seqAtStart = mutationSeq;
    setSnapshot({
      ...snapshot,
      isRevalidating: true,
    });

    const run = (async () => {
      try {
        const result = await fetchPolicy({ headers: getHeaders() });
        if (disposed || !isHost) return null;
        if (result.ok && seqAtStart === mutationSeq && !snapshot.isUpdating) {
          lastSeedKey = `${result.policy.paused}:${result.policy.excludePasswords}`;
          setSnapshot({
            ...snapshot,
            policy: result.policy,
            isRevalidating: false,
          });
        } else {
          setSnapshot({
            ...snapshot,
            isRevalidating: false,
          });
        }
        return result;
      } catch {
        if (!disposed) {
          setSnapshot({
            ...snapshot,
            isRevalidating: false,
          });
        }
        return null;
      } finally {
        inFlightRevalidate = null;
      }
    })();

    inFlightRevalidate = run;
    return run;
  };

  const scheduleFocusRevalidate = () => {
    if (disposed || !isHost) return;
    clearFocusTimer();

    const elapsed = now() - lastFocusRevalidateAt;
    if (elapsed < focusCooldownMs) {
      return;
    }

    focusDebounceTimer = setTimeoutFn(() => {
      focusDebounceTimer = null;
      void revalidate({ force: false });
    }, focusDebounceMs);
  };

  const updatePolicy = async (
    patch: Partial<HostClipboardSyncState>,
  ): Promise<HostClipboardSyncUpdateResult> => {
    if (disposed || !isHost) {
      return {
        ok: false,
        error: 'Only the host machine can update host clipboard sync policy',
      };
    }
    if (snapshot.isUpdating) {
      return {
        ok: false,
        error: 'Host clipboard sync update already in progress',
      };
    }

    const prevPolicy = snapshot.policy;
    const optimisticPolicy: HostClipboardSyncState = {
      paused: typeof patch.paused === 'boolean' ? patch.paused : prevPolicy.paused,
      excludePasswords:
        typeof patch.excludePasswords === 'boolean'
          ? patch.excludePasswords
          : prevPolicy.excludePasswords,
    };

    mutationSeq += 1;
    setSnapshot({
      ...snapshot,
      policy: optimisticPolicy,
      isUpdating: true,
    });

    try {
      const result = await patchPolicy(patch, { headers: getHeaders() });
      if (disposed) return result;
      if (!result.ok) {
        setSnapshot({
          ...snapshot,
          policy: prevPolicy,
          isUpdating: false,
        });
        return result;
      }
      lastSeedKey = `${result.policy.paused}:${result.policy.excludePasswords}`;
      setSnapshot({
        ...snapshot,
        policy: result.policy,
        isUpdating: false,
      });
      return result;
    } catch (err) {
      if (!disposed) {
        setSnapshot({
          ...snapshot,
          policy: prevPolicy,
          isUpdating: false,
        });
      }
      return {
        ok: false,
        error:
          err instanceof Error && err.message
            ? err.message
            : 'Failed to update host clipboard sync',
      };
    }
  };

  const attachFocusListeners = () => {
    const win =
      options.windowTarget !== undefined
        ? options.windowTarget
        : typeof window !== 'undefined'
          ? window
          : null;
    const doc =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof document !== 'undefined'
          ? document
          : null;

    if (!win && !doc) return () => {};

    const onFocus = () => {
      scheduleFocusRevalidate();
    };
    const onVisibilityChange = () => {
      if (doc && !doc.hidden) {
        scheduleFocusRevalidate();
      }
    };

    win?.addEventListener('focus', onFocus);
    doc?.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      win?.removeEventListener('focus', onFocus);
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
      clearFocusTimer();
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHost: (nextIsHost) => {
      isHost = nextIsHost;
      if (!isHost) {
        clearFocusTimer();
      }
    },
    setGetHeaders: (nextGetHeaders) => {
      getHeaders = nextGetHeaders;
    },
    syncServerSeed: (seed) => {
      if (!seed || snapshot.isUpdating) return;
      const normalized = normalizeHostClipboardSyncPolicy(seed);
      const nextKey = `${normalized.paused}:${normalized.excludePasswords}`;
      if (nextKey === lastSeedKey) return;
      lastSeedKey = nextKey;
      setSnapshot({
        ...snapshot,
        policy: normalized,
      });
    },
    revalidate,
    updatePolicy,
    attachFocusListeners,
    dispose: () => {
      disposed = true;
      clearFocusTimer();
      listeners.clear();
    },
  };
}
