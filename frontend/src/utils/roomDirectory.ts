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
  now?: () => number;
  onCommit: (deviceId: string, entry: RoomDirectoryEntry) => void | Promise<void>;
  onFlush?: (deviceId: string, entry: RoomDirectoryEntry) => void;
  onChange?: (pendingEntries: RoomDirectoryEntry[]) => void;
}

export interface DeferredRemovalQueue {
  schedule: (entry: RoomDirectoryEntry) => boolean;
  cancel: (deviceId: string) => RoomDirectoryEntry | null;
  cancelAll: () => RoomDirectoryEntry[];
  commitNow: (deviceId: string) => boolean;
  pauseAll: () => void;
  resumeAll: () => void;
  setPinned: (pinned: boolean) => void;
  isPaused: () => boolean;
  isPinned: () => boolean;
  getRemainingMs: (deviceId: string) => number | null;
  reconcile: (entries: RoomDirectoryEntry[]) => RoomDirectoryEntry[];
  has: (deviceId: string) => boolean;
  getPendingIds: () => Set<string>;
  getPendingEntries: () => RoomDirectoryEntry[];
  flushAll: () => number;
}

interface DeferredRemovalRecord {
  entry: RoomDirectoryEntry;
  remainingMs: number;
  startedAt: number | null;
  paused: boolean;
  pinned: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createDeferredRemovalQueue(
  options: DeferredRemovalQueueOptions
): DeferredRemovalQueue {
  const delayMs = options.delayMs ?? ROOM_DIRECTORY_UNDO_WINDOW_MS;
  const getNow = options.now ?? (() => Date.now());
  const pending = new Map<string, DeferredRemovalRecord>();
  let queuePaused = false;
  let queuePinned = false;

  const snapshotPendingEntries = (): RoomDirectoryEntry[] =>
    Array.from(pending.values(), (record) => record.entry);

  const notifyChange = () => {
    options.onChange?.(snapshotPendingEntries());
  };

  const resetFlagsIfEmpty = () => {
    if (pending.size === 0) {
      queuePaused = false;
      queuePinned = false;
    }
  };

  const clearRecordTimer = (record: DeferredRemovalRecord) => {
    if (record.timer !== null) {
      clearTimeout(record.timer);
      record.timer = null;
    }
  };

  const freezeRecordRemaining = (record: DeferredRemovalRecord, now: number) => {
    if (record.startedAt !== null) {
      const elapsed = Math.max(0, now - record.startedAt);
      record.remainingMs = Math.max(0, record.remainingMs - elapsed);
      record.startedAt = null;
    }
    clearRecordTimer(record);
  };

  const startRecordTimer = (deviceId: string, record: DeferredRemovalRecord, now: number) => {
    if (record.paused || record.pinned) return;
    clearRecordTimer(record);
    record.startedAt = now;
    record.timer = setTimeout(() => {
      const current = pending.get(deviceId);
      if (!current || current.paused || current.pinned) return;
      current.timer = null;
      current.startedAt = null;
      current.remainingMs = 0;
      pending.delete(deviceId);
      resetFlagsIfEmpty();
      notifyChange();
      void options.onCommit(deviceId, current.entry);
    }, Math.max(0, record.remainingMs));
  };

  return {
    schedule(entry: RoomDirectoryEntry): boolean {
      if (pending.has(entry.deviceId)) {
        return false;
      }
      const now = getNow();
      const record: DeferredRemovalRecord = {
        entry,
        remainingMs: delayMs,
        startedAt: null,
        paused: queuePaused,
        pinned: queuePinned,
        timer: null,
      };
      pending.set(entry.deviceId, record);
      startRecordTimer(entry.deviceId, record, now);
      notifyChange();
      return true;
    },

    cancel(deviceId: string): RoomDirectoryEntry | null {
      const record = pending.get(deviceId);
      if (!record) return null;
      clearRecordTimer(record);
      pending.delete(deviceId);
      resetFlagsIfEmpty();
      notifyChange();
      return record.entry;
    },

    cancelAll(): RoomDirectoryEntry[] {
      if (pending.size === 0) return [];
      const cancelled: RoomDirectoryEntry[] = [];
      for (const record of pending.values()) {
        clearRecordTimer(record);
        cancelled.push(record.entry);
      }
      pending.clear();
      resetFlagsIfEmpty();
      notifyChange();
      return cancelled;
    },

    commitNow(deviceId: string): boolean {
      const record = pending.get(deviceId);
      if (!record) return false;
      clearRecordTimer(record);
      pending.delete(deviceId);
      resetFlagsIfEmpty();
      notifyChange();
      void options.onCommit(deviceId, record.entry);
      return true;
    },

    pauseAll(): void {
      const now = getNow();
      queuePaused = true;
      for (const record of pending.values()) {
        if (!record.paused) {
          freezeRecordRemaining(record, now);
          record.paused = true;
        }
      }
    },

    resumeAll(): void {
      const now = getNow();
      queuePaused = false;
      for (const [deviceId, record] of pending.entries()) {
        record.paused = false;
        if (!record.pinned && record.timer === null) {
          startRecordTimer(deviceId, record, now);
        }
      }
    },

    setPinned(pinned: boolean): void {
      const now = getNow();
      queuePinned = pinned;
      if (pinned) {
        for (const record of pending.values()) {
          freezeRecordRemaining(record, now);
          record.pinned = true;
        }
      } else {
        for (const [deviceId, record] of pending.entries()) {
          record.pinned = false;
          if (!record.paused && record.timer === null) {
            startRecordTimer(deviceId, record, now);
          }
        }
      }
    },

    isPaused(): boolean {
      return queuePaused;
    },

    isPinned(): boolean {
      return queuePinned;
    },

    getRemainingMs(deviceId: string): number | null {
      const record = pending.get(deviceId);
      if (!record) return null;
      if (record.startedAt !== null && !record.paused && !record.pinned) {
        return Math.max(0, record.remainingMs - Math.max(0, getNow() - record.startedAt));
      }
      return record.remainingMs;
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
      resetFlagsIfEmpty();
      notifyChange();
      const flushHandler = options.onFlush ?? options.onCommit;
      for (const [deviceId, record] of items) {
        clearRecordTimer(record);
        void flushHandler(deviceId, record.entry);
      }
      return items.length;
    },
  };
}

export function findRoomDirectoryRowFocusTarget(deviceId: string): HTMLElement | null {
  if (typeof document === 'undefined' || !deviceId) return null;
  const rows = document.querySelectorAll<HTMLElement>('[data-room-directory-device-id]');
  for (const row of rows) {
    if (row.getAttribute('data-room-directory-device-id') === deviceId) {
      const preferred = row.querySelector<HTMLElement>(
        '[data-room-directory-focus-target="true"]:not([disabled])'
      );
      if (preferred) return preferred;
      return row.querySelector<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    }
  }
  return null;
}

export function findFallbackRoomDirectoryFocusTarget(
  preferredDeviceIds: readonly string[] = []
): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  for (const deviceId of preferredDeviceIds) {
    const target = findRoomDirectoryRowFocusTarget(deviceId);
    if (target) return target;
  }
  const anyRowTarget = document.querySelector<HTMLElement>(
    '[data-room-directory-focus-target="true"]:not([disabled])'
  );
  if (anyRowTarget) return anyRowTarget;
  return (
    document.getElementById('main-content') ??
    document.querySelector<HTMLElement>('main')
  );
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
