import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
  putPeerPreferences,
} from '../utils/historyStore';
import {
  indexPeerPreferences,
  normalizePeerNickname,
  type PeerPreference,
} from '../utils/peerPreferences';
import {
  PEER_PREFERENCES_SYNC_DEBOUNCE_MS,
  createPeerPreferenceSyncController,
  type PeerPreferenceSyncController,
} from '../utils/peerPreferencesSync';

export interface PeerIdentityInput {
  deviceId: string;
  name: string;
  os: string;
  lastSeenAt?: number;
}

export interface UsePeerPreferencesOptions {
  /**
   * Shared peer preferences hydrated by `useWebSocket` on mount.
   * - `undefined`: standalone hook usage; falls back to `getAllPeerPreferences()`.
   * - `null`: shared hydration is in flight; skip duplicate IndexedDB read.
   * - `PeerPreference[]`: shared hydration completed.
   */
  hydratedPeerPreferences?: PeerPreference[] | null;
  debounceMs?: number;
}

export function usePeerPreferences(
  onlineDevices: ConnectedDevice[],
  options?: UsePeerPreferencesOptions
) {
  const hasSharedHydration = options?.hydratedPeerPreferences !== undefined;
  const sharedHydrated = options?.hydratedPeerPreferences ?? null;
  const debounceMs = options?.debounceMs ?? PEER_PREFERENCES_SYNC_DEBOUNCE_MS;

  const [standaloneHydrated, setStandaloneHydrated] = useState<PeerPreference[] | null>(null);
  const [overrides, setOverrides] = useState<Record<string, PeerPreference | null>>({});

  const effectiveHydrated = hasSharedHydration ? sharedHydrated : standaloneHydrated;
  const isHydrated = effectiveHydrated !== null;

  const peerPreferences = useMemo(() => {
    const merged = indexPeerPreferences(effectiveHydrated ?? []);
    for (const [deviceId, value] of Object.entries(overrides)) {
      if (value === null) {
        delete merged[deviceId];
      } else {
        merged[deviceId] = value;
      }
    }
    return merged;
  }, [effectiveHydrated, overrides]);

  const prefsRef = useRef<Record<string, PeerPreference>>({});
  const controllerRef = useRef<PeerPreferenceSyncController | null>(null);

  useEffect(() => {
    prefsRef.current = peerPreferences;
  }, [peerPreferences]);

  // Fallback mount hydration when used standalone without shared useWebSocket hydration
  useEffect(() => {
    if (hasSharedHydration) return;
    let cancelled = false;
    void getAllPeerPreferences().then((records) => {
      if (cancelled) return;
      setStandaloneHydrated(records);
    });
    return () => {
      cancelled = true;
    };
  }, [hasSharedHydration]);

  // Create debounced batch write controller and register pagehide/unmount flush
  useEffect(() => {
    const controller = createPeerPreferenceSyncController({
      debounceMs,
      getCurrentPreferences: () => prefsRef.current,
      onFlushApplied: (batch) => {
        setOverrides((prev) => {
          const next = { ...prev };
          for (const pref of batch) {
            const latest = prefsRef.current[pref.deviceId];
            if (!latest) continue;
            next[pref.deviceId] = {
              ...latest,
              lastKnownName: pref.lastKnownName,
              lastKnownOs: pref.lastKnownOs,
              lastSeenAt: Math.max(latest.lastSeenAt || 0, pref.lastSeenAt),
            };
          }
          return next;
        });
      },
      putBatch: putPeerPreferences,
      putSingle: putPeerPreference,
      deleteSingle: deletePeerPreference,
    });
    controllerRef.current = controller;

    // Best-effort flush before tab teardown; note browsers may still abort async
    // IndexedDB transactions started during pagehide if the page terminates immediately.
    const handlePageHide = () => {
      void controller.flush();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [debounceMs]);

  // Buffer background lastKnownName, lastKnownOs, and lastSeenAt updates for saved peers
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    controllerRef.current?.enqueueOnlineDevices(onlineDevices);
  }, [onlineDevices, isHydrated]);

  const toggleFavoritePeer = useCallback(async (peer: PeerIdentityInput): Promise<boolean> => {
    const deviceId = peer.deviceId.trim();
    if (!deviceId) return false;

    const controller = controllerRef.current;
    const bufferedPatch = controller?.consumePendingPatch(deviceId);
    const existing = prefsRef.current[deviceId];
    const nextIsFavorite = !existing?.isFavorite;
    const now = Date.now();
    const nickname = existing?.nickname ?? null;

    if (!nextIsFavorite && !nickname) {
      const nextSnapshot = { ...prefsRef.current };
      delete nextSnapshot[deviceId];
      prefsRef.current = nextSnapshot;

      setOverrides((prev) => ({
        ...prev,
        [deviceId]: null,
      }));
      if (controller) {
        await controller.persistImmediateDelete(deviceId);
      } else {
        await deletePeerPreference(deviceId);
      }
      return false;
    }

    const updated: PeerPreference = {
      deviceId,
      isFavorite: nextIsFavorite,
      nickname,
      lastKnownName:
        peer.name?.trim() || bufferedPatch?.lastKnownName || existing?.lastKnownName || 'Device',
      lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing?.lastKnownOs || 'Browser',
      pinnedAt: nextIsFavorite ? existing?.pinnedAt ?? now : null,
      lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing?.lastSeenAt ?? now,
    };

    prefsRef.current = {
      ...prefsRef.current,
      [deviceId]: updated,
    };
    setOverrides((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));

    if (controller) {
      await controller.persistImmediatePut(updated);
    } else {
      await putPeerPreference(updated);
    }
    return nextIsFavorite;
  }, []);

  const setPeerNickname = useCallback(
    async (peer: PeerIdentityInput, rawNickname: string | null): Promise<string | null> => {
      const deviceId = peer.deviceId.trim();
      if (!deviceId) return null;

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const existing = prefsRef.current[deviceId];
      const normalized = normalizePeerNickname(rawNickname);
      const isFavorite = Boolean(existing?.isFavorite);
      const now = Date.now();

      if (!normalized && !isFavorite) {
        const nextSnapshot = { ...prefsRef.current };
        delete nextSnapshot[deviceId];
        prefsRef.current = nextSnapshot;

        setOverrides((prev) => ({
          ...prev,
          [deviceId]: null,
        }));
        if (controller) {
          await controller.persistImmediateDelete(deviceId);
        } else {
          await deletePeerPreference(deviceId);
        }
        return null;
      }

      const updated: PeerPreference = {
        deviceId,
        isFavorite,
        nickname: normalized,
        lastKnownName:
          peer.name?.trim() || bufferedPatch?.lastKnownName || existing?.lastKnownName || 'Device',
        lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing?.lastKnownOs || 'Browser',
        pinnedAt: isFavorite ? existing?.pinnedAt ?? now : null,
        lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing?.lastSeenAt ?? now,
      };

      prefsRef.current = {
        ...prefsRef.current,
        [deviceId]: updated,
      };
      setOverrides((prev) => ({
        ...prev,
        [deviceId]: updated,
      }));

      if (controller) {
        await controller.persistImmediatePut(updated);
      } else {
        await putPeerPreference(updated);
      }
      return normalized;
    },
    []
  );

  const clearFavoritePeer = useCallback(async (rawDeviceId: string): Promise<void> => {
    const deviceId = rawDeviceId.trim();
    if (!deviceId) return;

    const controller = controllerRef.current;
    const bufferedPatch = controller?.consumePendingPatch(deviceId);
    const existing = prefsRef.current[deviceId];
    if (!existing || !existing.isFavorite) return;

    if (!existing.nickname) {
      const nextSnapshot = { ...prefsRef.current };
      delete nextSnapshot[deviceId];
      prefsRef.current = nextSnapshot;

      setOverrides((prev) => ({
        ...prev,
        [deviceId]: null,
      }));
      if (controller) {
        await controller.persistImmediateDelete(deviceId);
      } else {
        await deletePeerPreference(deviceId);
      }
      return;
    }

    const updated: PeerPreference = {
      ...existing,
      lastKnownName: bufferedPatch?.lastKnownName || existing.lastKnownName,
      lastKnownOs: bufferedPatch?.lastKnownOs || existing.lastKnownOs,
      lastSeenAt: bufferedPatch?.lastSeenAt ?? existing.lastSeenAt,
      isFavorite: false,
      pinnedAt: null,
    };

    prefsRef.current = {
      ...prefsRef.current,
      [deviceId]: updated,
    };
    setOverrides((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));
    if (controller) {
      await controller.persistImmediatePut(updated);
    } else {
      await putPeerPreference(updated);
    }
  }, []);

  return {
    peerPreferences,
    toggleFavoritePeer,
    setPeerNickname,
    clearFavoritePeer,
  };
}
