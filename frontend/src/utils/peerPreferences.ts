export interface PeerPreference {
  deviceId: string;
  isFavorite: boolean;
  nickname: string | null;
  lastKnownName: string;
  lastKnownOs: string;
  pinnedAt: number | null;
  lastSeenAt: number;
}

export interface PeerLabelInput {
  id?: string;
  deviceId?: string;
  name?: string | null;
  roomAlias?: string | null;
  lastKnownName?: string | null;
}

export interface ResolvedPeerLabel {
  displayName: string;
  rawName: string;
  isOverridden: boolean;
  isLocalNickname: boolean;
}

export const MAX_PEER_NICKNAME_LENGTH = 40;
export const PEER_PREFERENCES_LIMIT = 200;

/**
 * Strip ASCII (0x00-0x1F) and C1 (0x7F-0x9F) control characters and cap length.
 */
export function sanitizePeerNickname(value: string): string {
  if (typeof value !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < value.length && cleaned.length < MAX_PEER_NICKNAME_LENGTH; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    cleaned += value[i];
  }
  return cleaned;
}

/**
 * Sanitize and trim a nickname for storage. Returns null when empty.
 */
export function normalizePeerNickname(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = sanitizePeerNickname(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function sanitizePeerPreferences(items: unknown[]): PeerPreference[] {
  const map = new Map<string, PeerPreference>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<PeerPreference>;
    if (typeof candidate.deviceId !== 'string') continue;
    const deviceId = candidate.deviceId.trim();
    if (!deviceId) continue;

    const isFavorite = Boolean(candidate.isFavorite);
    const nickname = normalizePeerNickname(candidate.nickname);
    if (!isFavorite && !nickname) continue;

    const lastKnownName =
      typeof candidate.lastKnownName === 'string' && candidate.lastKnownName.trim().length > 0
        ? candidate.lastKnownName.trim()
        : 'Device';
    const lastKnownOs =
      typeof candidate.lastKnownOs === 'string' && candidate.lastKnownOs.trim().length > 0
        ? candidate.lastKnownOs.trim()
        : 'Browser';
    const pinnedAt =
      isFavorite && typeof candidate.pinnedAt === 'number' && Number.isFinite(candidate.pinnedAt)
        ? candidate.pinnedAt
        : isFavorite
          ? 0
          : null;
    const lastSeenAt =
      typeof candidate.lastSeenAt === 'number' && Number.isFinite(candidate.lastSeenAt)
        ? candidate.lastSeenAt
        : 0;

    map.set(deviceId, {
      deviceId,
      isFavorite,
      nickname,
      lastKnownName,
      lastKnownOs,
      pinnedAt,
      lastSeenAt,
    });
  }

  return Array.from(map.values())
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
    .slice(0, PEER_PREFERENCES_LIMIT);
}

/**
 * Resolve a peer's display name:
 * 1. Local private nickname (highest priority)
 * 2. Shared room alias (if present)
 * 3. Live self-reported name / lastKnownName
 * Always exposes the raw self-reported name for secondary display when overridden.
 */
export function resolvePeerLabel(
  peer: PeerLabelInput,
  pref?: PeerPreference | null
): ResolvedPeerLabel {
  const rawName =
    (typeof peer.name === 'string' && peer.name.trim()) ||
    (typeof peer.lastKnownName === 'string' && peer.lastKnownName.trim()) ||
    (typeof pref?.lastKnownName === 'string' && pref.lastKnownName.trim()) ||
    'Device';

  const localNickname = normalizePeerNickname(pref?.nickname);
  if (localNickname) {
    return {
      displayName: localNickname,
      rawName,
      isOverridden: localNickname !== rawName,
      isLocalNickname: true,
    };
  }

  const roomAlias = typeof peer.roomAlias === 'string' ? peer.roomAlias.trim() : '';
  if (roomAlias) {
    return {
      displayName: roomAlias,
      rawName,
      isOverridden: roomAlias !== rawName,
      isLocalNickname: false,
    };
  }

  return {
    displayName: rawName,
    rawName,
    isOverridden: false,
    isLocalNickname: false,
  };
}

function getPeerKey(peer: { id?: string; deviceId?: string }): string {
  return (peer.id ?? peer.deviceId ?? '').trim();
}

/**
 * Sort online peers so locally favorited peers appear first (ordered by pinnedAt, then name),
 * followed by host-pinned peers and remaining peers alphabetically.
 */
export function sortPeersWithFavorites<
  T extends PeerLabelInput & { isPinned?: boolean }
>(peers: T[], prefsById: Record<string, PeerPreference>): T[] {
  return [...peers].sort((a, b) => {
    const aId = getPeerKey(a);
    const bId = getPeerKey(b);
    const aPref = aId ? prefsById[aId] : undefined;
    const bPref = bId ? prefsById[bId] : undefined;

    const aFav = Boolean(aPref?.isFavorite);
    const bFav = Boolean(bPref?.isFavorite);
    if (aFav !== bFav) return aFav ? -1 : 1;

    if (aFav && bFav) {
      const aPinnedAt = aPref?.pinnedAt ?? Number.MAX_SAFE_INTEGER;
      const bPinnedAt = bPref?.pinnedAt ?? Number.MAX_SAFE_INTEGER;
      if (aPinnedAt !== bPinnedAt) return aPinnedAt - bPinnedAt;
    } else {
      const aHostPin = Boolean(a.isPinned);
      const bHostPin = Boolean(b.isPinned);
      if (aHostPin !== bHostPin) return aHostPin ? -1 : 1;
    }

    const aLabel = resolvePeerLabel(a, aPref).displayName.toLowerCase();
    const bLabel = resolvePeerLabel(b, bPref).displayName.toLowerCase();
    return aLabel.localeCompare(bLabel);
  });
}

/**
 * Collect locally favorited peers that are not currently online,
 * sorted by most recently seen first.
 */
export function getOfflineFavorites(
  onlineDeviceIds: Set<string>,
  prefsById: Record<string, PeerPreference>,
  excludeDeviceId?: string
): PeerPreference[] {
  const excluded = (excludeDeviceId || '').trim();
  return Object.values(prefsById)
    .filter(
      (pref) =>
        pref &&
        pref.isFavorite &&
        pref.deviceId !== excluded &&
        !onlineDeviceIds.has(pref.deviceId)
    )
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
}

export function indexPeerPreferences(prefs: PeerPreference[]): Record<string, PeerPreference> {
  const map: Record<string, PeerPreference> = {};
  for (const pref of prefs) {
    if (pref && pref.deviceId) {
      map[pref.deviceId] = pref;
    }
  }
  return map;
}
