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

export function formatLastSeen(lastSeenAt: number, now: number = Date.now()): string {
  if (!Number.isFinite(lastSeenAt) || lastSeenAt <= 0) return 'recently';
  const diffMs = Math.max(0, now - lastSeenAt);
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'yesterday';
  return `${diffDays}d ago`;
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
