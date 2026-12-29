import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HostClipboardPolicyController,
  HostClipboardPolicySnapshot,
  HostClipboardSyncFetchResult,
  HostClipboardSyncState,
  HostClipboardSyncUpdateResult,
} from '../utils/hostClipboardSync.ts';

export type {
  HostClipboardDocumentTarget,
  HostClipboardPolicyController,
  HostClipboardPolicyControllerOptions,
  HostClipboardPolicySnapshot,
  HostClipboardTimerHandle,
  HostClipboardWindowTarget,
} from '../utils/hostClipboardSync.ts';

export interface UseHostClipboardPolicyOptions {
  isHost: boolean;
  initialPolicy?: Partial<HostClipboardSyncState> | null;
  isConnected: boolean;
  isSettingsModalOpen: boolean;
  getHeaders: () => Record<string, string>;
  focusDebounceMs?: number;
  focusCooldownMs?: number;
}

export interface UseHostClipboardPolicyReturn {
  policy: HostClipboardSyncState;
  isUpdating: boolean;
  isRevalidating: boolean;
  updatePolicy: (
    patch: Partial<HostClipboardSyncState>,
  ) => Promise<HostClipboardSyncUpdateResult>;
  revalidate: (options?: { force?: boolean }) => Promise<HostClipboardSyncFetchResult | null>;
}

const DEFAULT_SNAPSHOT: HostClipboardPolicySnapshot = {
  policy: { paused: false, excludePasswords: true },
  isUpdating: false,
  isRevalidating: false,
};

export function useHostClipboardPolicy({
  isHost,
  initialPolicy,
  isConnected,
  isSettingsModalOpen,
  getHeaders,
  focusDebounceMs,
  focusCooldownMs,
}: UseHostClipboardPolicyOptions): UseHostClipboardPolicyReturn {
  const [snapshot, setSnapshot] = useState<HostClipboardPolicySnapshot>(() =>
    initialPolicy
      ? {
          policy: {
            paused: Boolean(initialPolicy.paused),
            excludePasswords: initialPolicy.excludePasswords !== false,
          },
          isUpdating: false,
          isRevalidating: false,
        }
      : DEFAULT_SNAPSHOT,
  );

  const controllerRef = useRef<HostClipboardPolicyController | null>(null);
  const loaderRef = useRef<Promise<HostClipboardPolicyController> | null>(null);
  const initialPolicyRef = useRef(initialPolicy);
  const getHeadersRef = useRef(getHeaders);
  const prevConnectedRef = useRef(false);
  const prevModalOpenRef = useRef(false);

  useEffect(() => {
    initialPolicyRef.current = initialPolicy;
    if (isHost && initialPolicy) {
      controllerRef.current?.syncServerSeed(initialPolicy);
    }
  }, [isHost, initialPolicy]);

  useEffect(() => {
    getHeadersRef.current = getHeaders;
    controllerRef.current?.setGetHeaders(getHeaders);
  }, [getHeaders]);

  const ensureController = useCallback((): Promise<HostClipboardPolicyController> => {
    if (controllerRef.current) {
      return Promise.resolve(controllerRef.current);
    }
    if (!loaderRef.current) {
      loaderRef.current = import('../utils/hostClipboardSync.ts').then(
        ({ createHostClipboardPolicyController }) => {
          const ctrl = createHostClipboardPolicyController({
            isHost: true,
            initialPolicy: initialPolicyRef.current,
            getHeaders: () => getHeadersRef.current(),
            focusDebounceMs,
            focusCooldownMs,
          });
          controllerRef.current = ctrl;
          setSnapshot(ctrl.getSnapshot());
          return ctrl;
        },
      );
    }
    return loaderRef.current;
  }, [focusDebounceMs, focusCooldownMs]);

  useEffect(() => {
    controllerRef.current?.setHost(isHost);
    if (!isHost) return;

    let cancelled = false;
    let unsub: (() => void) | null = null;
    let detachFocus: (() => void) | null = null;

    void ensureController().then((ctrl) => {
      if (cancelled) return;
      ctrl.setHost(true);
      unsub = ctrl.subscribe(() => setSnapshot(ctrl.getSnapshot()));
      detachFocus = ctrl.attachFocusListeners();
      setSnapshot(ctrl.getSnapshot());
    });

    return () => {
      cancelled = true;
      unsub?.();
      detachFocus?.();
    };
  }, [isHost, ensureController]);

  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = isConnected;
    if (isHost && isConnected && !wasConnected) {
      void ensureController().then((ctrl) => ctrl.revalidate({ force: true }));
    }
  }, [isHost, isConnected, ensureController]);

  useEffect(() => {
    const wasOpen = prevModalOpenRef.current;
    prevModalOpenRef.current = isSettingsModalOpen;
    if (isHost && isSettingsModalOpen && !wasOpen) {
      void ensureController().then((ctrl) => ctrl.revalidate({ force: true }));
    }
  }, [isHost, isSettingsModalOpen, ensureController]);

  const updatePolicy = useCallback(
    async (
      patch: Partial<HostClipboardSyncState>,
    ): Promise<HostClipboardSyncUpdateResult> => {
      if (!isHost) {
        return {
          ok: false,
          error: 'Only the host machine can update host clipboard sync policy',
        };
      }
      const ctrl = await ensureController();
      return ctrl.updatePolicy(patch);
    },
    [isHost, ensureController],
  );

  const revalidate = useCallback(
    async (opts?: { force?: boolean }): Promise<HostClipboardSyncFetchResult | null> => {
      if (!isHost) return null;
      const ctrl = await ensureController();
      return ctrl.revalidate(opts);
    },
    [isHost, ensureController],
  );

  return {
    policy: snapshot.policy,
    isUpdating: snapshot.isUpdating,
    isRevalidating: snapshot.isRevalidating,
    updatePolicy,
    revalidate,
  };
}
