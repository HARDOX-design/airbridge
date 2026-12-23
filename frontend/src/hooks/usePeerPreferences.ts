import { useState, useEffect, useCallback, useRef } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
} from '../utils/historyStore';
import {
  indexPeerPreferences,
  normalizePeerNickname,
  type PeerPreference,
} from '../utils/peerPreferences';

export interface PeerIdentityInput {
  deviceId: string;
  name: string;
  os: string;
  lastSeenAt?: number;
}

const LAST_SEEN_REFRESH_INTERVAL_MS = 60_000;

export function usePeerPreferences(onlineDevices: ConnectedDevice[]) {
  const [peerPreferences, setPeerPreferences] = useState<Record<string, PeerPreference>>({});
  const prefsRef = useRef<Record<string, PeerPreference>>({});

  useEffect(() => {
    prefsRef.current = peerPreferences;
  }, [peerPreferences]);

  // Hydrate peer preferences from IndexedDB on mount
  useEffect(() => {
    let cancelled = false;
    void getAllPeerPreferences().then((records) => {
      if (cancelled) return;
      setPeerPreferences((prev) => {
        const hydrated = indexPeerPreferences(records);
        return { ...hydrated, ...prev };
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep lastKnownName, lastKnownOs, and lastSeenAt fresh for already-saved peers when they are online
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    let cancelled = false;

    void Promise.resolve().then(async () => {
      if (cancelled) return;
      const current = prefsRef.current;
      const now = Date.now();
      const updates: PeerPreference[] = [];

      for (const dev of onlineDevices) {
        const existing = current[dev.id];
        if (!existing) continue;
        const nextName = dev.name?.trim() || existing.lastKnownName;
        const nextOs = dev.os || existing.lastKnownOs;
        const metadataChanged =
          nextName !== existing.lastKnownName || nextOs !== existing.lastKnownOs;
        const staleLastSeen = now - (existing.lastSeenAt || 0) >= LAST_SEEN_REFRESH_INTERVAL_MS;

        if (metadataChanged || staleLastSeen) {
          updates.push({
            ...existing,
            lastKnownName: nextName,
            lastKnownOs: nextOs,
            lastSeenAt: now,
          });
        }
      }

      if (updates.length === 0 || cancelled) return;

      await Promise.all(updates.map((pref) => putPeerPreference(pref)));
      if (cancelled) return;

      setPeerPreferences((prev) => {
        const next = { ...prev };
        for (const pref of updates) {
          const latest = prev[pref.deviceId];
          if (!latest) continue;
          next[pref.deviceId] = {
            ...latest,
            lastKnownName: pref.lastKnownName,
            lastKnownOs: pref.lastKnownOs,
            lastSeenAt: pref.lastSeenAt,
          };
        }
        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [onlineDevices]);

  const toggleFavoritePeer = useCallback(async (peer: PeerIdentityInput): Promise<boolean> => {
    const deviceId = peer.deviceId.trim();
    if (!deviceId) return false;

    const existing = prefsRef.current[deviceId];
    const nextIsFavorite = !existing?.isFavorite;
    const now = Date.now();
    const nickname = existing?.nickname ?? null;

    if (!nextIsFavorite && !nickname) {
      setPeerPreferences((prev) => {
        const next = { ...prev };
        delete next[deviceId];
        return next;
      });
      await deletePeerPreference(deviceId);
      return false;
    }

    const updated: PeerPreference = {
      deviceId,
      isFavorite: nextIsFavorite,
      nickname,
      lastKnownName: peer.name?.trim() || existing?.lastKnownName || 'Device',
      lastKnownOs: peer.os || existing?.lastKnownOs || 'Browser',
      pinnedAt: nextIsFavorite ? existing?.pinnedAt ?? now : null,
      lastSeenAt: peer.lastSeenAt ?? existing?.lastSeenAt ?? now,
    };

    setPeerPreferences((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));
    await putPeerPreference(updated);
    return nextIsFavorite;
  }, []);

  const setPeerNickname = useCallback(
    async (peer: PeerIdentityInput, rawNickname: string | null): Promise<string | null> => {
      const deviceId = peer.deviceId.trim();
      if (!deviceId) return null;

      const existing = prefsRef.current[deviceId];
      const normalized = normalizePeerNickname(rawNickname);
      const isFavorite = Boolean(existing?.isFavorite);
      const now = Date.now();

      if (!normalized && !isFavorite) {
        setPeerPreferences((prev) => {
          const next = { ...prev };
          delete next[deviceId];
          return next;
        });
        await deletePeerPreference(deviceId);
        return null;
      }

      const updated: PeerPreference = {
        deviceId,
        isFavorite,
        nickname: normalized,
        lastKnownName: peer.name?.trim() || existing?.lastKnownName || 'Device',
        lastKnownOs: peer.os || existing?.lastKnownOs || 'Browser',
        pinnedAt: isFavorite ? existing?.pinnedAt ?? now : null,
        lastSeenAt: peer.lastSeenAt ?? existing?.lastSeenAt ?? now,
      };

      setPeerPreferences((prev) => ({
        ...prev,
        [deviceId]: updated,
      }));
      await putPeerPreference(updated);
      return normalized;
    },
    []
  );

  const clearFavoritePeer = useCallback(async (rawDeviceId: string): Promise<void> => {
    const deviceId = rawDeviceId.trim();
    if (!deviceId) return;

    const existing = prefsRef.current[deviceId];
    if (!existing || !existing.isFavorite) return;

    if (!existing.nickname) {
      setPeerPreferences((prev) => {
        if (!prev[deviceId]) return prev;
        const next = { ...prev };
        delete next[deviceId];
        return next;
      });
      await deletePeerPreference(deviceId);
      return;
    }

    const updated: PeerPreference = {
      ...existing,
      isFavorite: false,
      pinnedAt: null,
    };

    setPeerPreferences((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));
    await putPeerPreference(updated);
  }, []);

  return {
    peerPreferences,
    toggleFavoritePeer,
    setPeerNickname,
    clearFavoritePeer,
  };
}
