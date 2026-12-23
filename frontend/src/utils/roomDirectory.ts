import { isLocaleCatalogLoaded, translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';

export interface RoomDirectoryEntry {
  deviceId: string;
  roomAlias: string | null;
  isPinned: boolean;
  lastKnownName: string;
  os: string;
  lastSeenAt: number;
  isOnline: boolean;
  battery?: {
    level: number;
    charging: boolean;
  } | null;
  ip?: string;
}

export const MAX_ROOM_ALIAS_LENGTH = 40;
export const ROOM_DIRECTORY_UNDO_WINDOW_MS = 5000;

export function sanitizeAliasInput(value: string): string {
  // Strip ASCII and C1 control characters and cap length
  let cleaned = '';
  for (let i = 0; i < value.length && cleaned.length < MAX_ROOM_ALIAS_LENGTH; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    cleaned += value[i];
  }
  return cleaned;
}

export function resolveNextRoomAlias(draft: string, lastKnownName: string): string | null {
  const cleaned = sanitizeAliasInput(draft).trim();
  const originalName = typeof lastKnownName === 'string' ? lastKnownName.trim() : '';
  if (!cleaned || cleaned === originalName) {
    return null;
  }
  return cleaned;
}

export function markRoomDirectoryOffline(entries: RoomDirectoryEntry[]): RoomDirectoryEntry[] {
  if (entries.length === 0 || entries.every((entry) => !entry.isOnline)) {
    return entries;
  }
  return entries.map((entry) => (entry.isOnline ? { ...entry, isOnline: false } : entry));
}

export function reconcileRoomDirectoryWithPendingRemovals(
  entries: RoomDirectoryEntry[],
  pendingIds: ReadonlySet<string>
): RoomDirectoryEntry[] {
  if (pendingIds.size === 0 || entries.length === 0) {
    return entries;
  }
  return entries.filter((entry) => entry && !pendingIds.has(entry.deviceId));
}

export function restoreRemovedRoomDirectoryEntry(
  entries: RoomDirectoryEntry[],
  restored: RoomDirectoryEntry
): RoomDirectoryEntry[] {
  if (entries.some((entry) => entry.deviceId === restored.deviceId)) {
    return entries;
  }
  return [...entries, restored];
}

export interface DeferredRemovalQueueOptions {
  delayMs?: number;
  onCommit: (deviceId: string, entry: RoomDirectoryEntry) => void | Promise<void>;
  onFlush?: (deviceId: string, entry: RoomDirectoryEntry) => void;
  onChange?: (pendingEntries: RoomDirectoryEntry[]) => void;
}

export interface DeferredRemovalQueue {
  schedule: (entry: RoomDirectoryEntry) => boolean;
  cancel: (deviceId: string) => RoomDirectoryEntry | null;
  cancelAll: () => RoomDirectoryEntry[];
  reconcile: (entries: RoomDirectoryEntry[]) => RoomDirectoryEntry[];
  has: (deviceId: string) => boolean;
  getPendingIds: () => Set<string>;
  getPendingEntries: () => RoomDirectoryEntry[];
  flushAll: () => number;
}

export function createDeferredRemovalQueue(
  options: DeferredRemovalQueueOptions
): DeferredRemovalQueue {
  const delayMs = options.delayMs ?? ROOM_DIRECTORY_UNDO_WINDOW_MS;
  const pending = new Map<
    string,
    { entry: RoomDirectoryEntry; timer: ReturnType<typeof setTimeout> }
  >();

  const snapshotPendingEntries = (): RoomDirectoryEntry[] =>
    Array.from(pending.values(), (record) => record.entry);

  const notifyChange = () => {
    options.onChange?.(snapshotPendingEntries());
  };

  return {
    schedule(entry: RoomDirectoryEntry): boolean {
      if (pending.has(entry.deviceId)) {
        return false;
      }
      const timer = setTimeout(() => {
        const record = pending.get(entry.deviceId);
        if (!record) return;
        pending.delete(entry.deviceId);
        notifyChange();
        void options.onCommit(entry.deviceId, record.entry);
      }, delayMs);
      pending.set(entry.deviceId, { entry, timer });
      notifyChange();
      return true;
    },

    cancel(deviceId: string): RoomDirectoryEntry | null {
      const record = pending.get(deviceId);
      if (!record) return null;
      clearTimeout(record.timer);
      pending.delete(deviceId);
      notifyChange();
      return record.entry;
    },

    cancelAll(): RoomDirectoryEntry[] {
      if (pending.size === 0) return [];
      const cancelled: RoomDirectoryEntry[] = [];
      for (const record of pending.values()) {
        clearTimeout(record.timer);
        cancelled.push(record.entry);
      }
      pending.clear();
      notifyChange();
      return cancelled;
    },

    reconcile(entries: RoomDirectoryEntry[]): RoomDirectoryEntry[] {
      if (pending.size === 0 || entries.length === 0) {
        return entries;
      }
      const filtered: RoomDirectoryEntry[] = [];
      let updatedSnapshot = false;
      for (const entry of entries) {
        if (!entry) continue;
        const record = pending.get(entry.deviceId);
        if (record) {
          if (record.entry !== entry) {
            record.entry = entry;
            updatedSnapshot = true;
          }
          continue;
        }
        filtered.push(entry);
      }
      if (updatedSnapshot) {
        notifyChange();
      }
      return filtered;
    },

    has(deviceId: string): boolean {
      return pending.has(deviceId);
    },

    getPendingIds(): Set<string> {
      return new Set(pending.keys());
    },

    getPendingEntries(): RoomDirectoryEntry[] {
      return snapshotPendingEntries();
    },

    flushAll(): number {
      if (pending.size === 0) return 0;
      const items = Array.from(pending.entries());
      pending.clear();
      notifyChange();
      const flushHandler = options.onFlush ?? options.onCommit;
      for (const [deviceId, record] of items) {
        clearTimeout(record.timer);
        void flushHandler(deviceId, record.entry);
      }
      return items.length;
    },
  };
}

export function getResolvedDeviceName(entry: {
  roomAlias?: string | null;
  lastKnownName?: string | null;
  name?: string | null;
}): string {
  const alias = typeof entry.roomAlias === 'string' ? entry.roomAlias.trim() : '';
  if (alias) return alias;
  const fallback =
    (typeof entry.lastKnownName === 'string' && entry.lastKnownName.trim()) ||
    (typeof entry.name === 'string' && entry.name.trim()) ||
    'Office Device';
  return fallback;
}

export function formatLastSeen(
  lastSeenAt: number,
  now: number = Date.now(),
  locale?: SupportedLocale
): string {
  const useLocalized = Boolean(
    locale && (isLocaleCatalogLoaded(locale) || isLocaleCatalogLoaded('en'))
  );

  if (!Number.isFinite(lastSeenAt) || lastSeenAt <= 0) {
    return useLocalized && locale
      ? translate(locale, 'roomDirectory.lastSeenRecently')
      : 'recently';
  }
  const diffMs = Math.max(0, now - lastSeenAt);
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) {
    return useLocalized && locale
      ? translate(locale, 'roomDirectory.lastSeenJustNow')
      : 'just now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return useLocalized && locale
      ? translate(locale, 'roomDirectory.lastSeenMinutesAgo', { count: diffMin })
      : `${diffMin}m ago`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return useLocalized && locale
      ? translate(locale, 'roomDirectory.lastSeenHoursAgo', { count: diffHours })
      : `${diffHours}h ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) {
    return useLocalized && locale
      ? translate(locale, 'roomDirectory.lastSeenYesterday')
      : 'yesterday';
  }
  return useLocalized && locale
    ? translate(locale, 'roomDirectory.lastSeenDaysAgo', { count: diffDays })
    : `${diffDays}d ago`;
}

export interface PartitionedRoomDirectory {
  pinned: RoomDirectoryEntry[];
  others: RoomDirectoryEntry[];
  onlineCount: number;
  offlineCount: number;
  totalCount: number;
}

function sortEntries(entries: RoomDirectoryEntry[]): RoomDirectoryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    if (a.isOnline) {
      return getResolvedDeviceName(a).toLowerCase().localeCompare(getResolvedDeviceName(b).toLowerCase());
    }
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });
}

export function partitionRoomDirectory(
  entries: RoomDirectoryEntry[],
  options?: { excludeDeviceId?: string }
): PartitionedRoomDirectory {
  const excludeId = options?.excludeDeviceId?.trim() || '';
  const filtered = excludeId
    ? entries.filter((entry) => entry && entry.deviceId !== excludeId)
    : entries.filter(Boolean);

  const pinnedRaw: RoomDirectoryEntry[] = [];
  const othersRaw: RoomDirectoryEntry[] = [];
  let onlineCount = 0;
  let offlineCount = 0;

  for (const entry of filtered) {
    if (entry.isOnline) onlineCount++;
    else offlineCount++;

    if (entry.isPinned) pinnedRaw.push(entry);
    else othersRaw.push(entry);
  }

  return {
    pinned: sortEntries(pinnedRaw),
    others: sortEntries(othersRaw),
    onlineCount,
    offlineCount,
    totalCount: filtered.length,
  };
}
