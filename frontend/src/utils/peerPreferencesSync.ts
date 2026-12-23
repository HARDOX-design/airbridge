import type { PeerPreference } from './peerPreferences.ts';

export const LAST_SEEN_REFRESH_INTERVAL_MS = 60_000;
export const PEER_PREFERENCES_SYNC_DEBOUNCE_MS = 1_000;

export interface PendingPeerMetadataPatch {
  lastKnownName: string;
  lastKnownOs: string;
  lastSeenAt: number;
}

export interface PeerPresenceSample {
  id: string;
  name?: string | null;
  os?: string | null;
}

export interface PeerPreferenceSyncControllerOptions {
  debounceMs?: number;
  refreshIntervalMs?: number;
  now?: () => number;
  getCurrentPreferences: () => Record<string, PeerPreference>;
  onFlushApplied?: (batch: PeerPreference[]) => void;
  putBatch: (preferences: PeerPreference[]) => Promise<void>;
  putSingle: (preference: PeerPreference) => Promise<void>;
  deleteSingle: (deviceId: string) => Promise<void>;
}

export interface PeerPreferenceSyncController {
  enqueueOnlineDevices: (onlineDevices: readonly PeerPresenceSample[]) => number;
  consumePendingPatch: (deviceId: string) => PendingPeerMetadataPatch | undefined;
  flush: () => Promise<void>;
  persistImmediatePut: (preference: PeerPreference) => Promise<void>;
  persistImmediateDelete: (deviceId: string) => Promise<void>;
  dispose: () => Promise<void>;
  hasPending: () => boolean;
}

/**
 * Coordinates debounced background presence updates (`lastKnownName`, `lastKnownOs`,
 * `lastSeenAt`) with immediate explicit user mutations (`toggleFavoritePeer`,
 * `setPeerNickname`) so rapid peer churn coalesces into batched IndexedDB writes
 * without ever overwriting newer user edits.
 */
export function createPeerPreferenceSyncController(
  options: PeerPreferenceSyncControllerOptions
): PeerPreferenceSyncController {
  const debounceMs = Math.max(0, options.debounceMs ?? PEER_PREFERENCES_SYNC_DEBOUNCE_MS);
  const refreshIntervalMs = options.refreshIntervalMs ?? LAST_SEEN_REFRESH_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  const pendingPatches = new Map<string, PendingPeerMetadataPatch>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let disposed = false;

  const clearScheduledTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const enqueueWrite = (task: () => Promise<void>): Promise<void> => {
    const run = writeChain.then(task);
    writeChain = run.catch(() => {});
    return run;
  };

  const flush = (): Promise<void> => {
    clearScheduledTimer();
    if (pendingPatches.size === 0) {
      return writeChain;
    }

    const entries = Array.from(pendingPatches.entries());
    pendingPatches.clear();

    const current = options.getCurrentPreferences();
    const batch: PeerPreference[] = [];

    for (const [deviceId, patch] of entries) {
      const latest = current[deviceId];
      if (!latest) continue;
      batch.push({
        ...latest,
        lastKnownName: patch.lastKnownName,
        lastKnownOs: patch.lastKnownOs,
        lastSeenAt: Math.max(latest.lastSeenAt || 0, patch.lastSeenAt),
      });
    }

    if (batch.length === 0) {
      return writeChain;
    }

    if (!disposed) {
      options.onFlushApplied?.(batch);
    }

    return enqueueWrite(() => options.putBatch(batch));
  };

  const enqueueOnlineDevices = (onlineDevices: readonly PeerPresenceSample[]): number => {
    if (disposed || onlineDevices.length === 0) return 0;

    const current = options.getCurrentPreferences();
    const timestamp = now();
    let dirtyCount = 0;

    for (const dev of onlineDevices) {
      const existing = current[dev.id];
      if (!existing) continue;

      const pending = pendingPatches.get(dev.id);
      const baseName = pending?.lastKnownName ?? existing.lastKnownName;
      const baseOs = pending?.lastKnownOs ?? existing.lastKnownOs;
      const baseLastSeenAt = pending?.lastSeenAt ?? existing.lastSeenAt;

      const nextName = dev.name?.trim() || baseName;
      const nextOs = dev.os || baseOs;
      const metadataChanged = nextName !== baseName || nextOs !== baseOs;
      const staleLastSeen = timestamp - (baseLastSeenAt || 0) >= refreshIntervalMs;

      if (metadataChanged || staleLastSeen) {
        pendingPatches.set(dev.id, {
          lastKnownName: nextName,
          lastKnownOs: nextOs,
          lastSeenAt: timestamp,
        });
        dirtyCount += 1;
      }
    }

    if (dirtyCount > 0) {
      clearScheduledTimer();
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, debounceMs);
    }

    return dirtyCount;
  };

  const consumePendingPatch = (deviceId: string): PendingPeerMetadataPatch | undefined => {
    const patch = pendingPatches.get(deviceId);
    if (patch) {
      pendingPatches.delete(deviceId);
      if (pendingPatches.size === 0) {
        clearScheduledTimer();
      }
    }
    return patch;
  };

  const persistImmediatePut = (preference: PeerPreference): Promise<void> => {
    pendingPatches.delete(preference.deviceId);
    if (pendingPatches.size === 0) {
      clearScheduledTimer();
    }
    return enqueueWrite(() => options.putSingle(preference));
  };

  const persistImmediateDelete = (deviceId: string): Promise<void> => {
    pendingPatches.delete(deviceId);
    if (pendingPatches.size === 0) {
      clearScheduledTimer();
    }
    return enqueueWrite(() => options.deleteSingle(deviceId));
  };

  const dispose = (): Promise<void> => {
    disposed = true;
    return flush();
  };

  const hasPending = (): boolean => pendingPatches.size > 0;

  return {
    enqueueOnlineDevices,
    consumePendingPatch,
    flush,
    persistImmediatePut,
    persistImmediateDelete,
    dispose,
    hasPending,
  };
}
