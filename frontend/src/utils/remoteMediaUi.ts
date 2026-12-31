import type { RemoteMediaState } from './remoteMedia';

const ARTWORK_HASH_RE = /^[a-f0-9]{64}$/;

export function buildMediaArtworkUrl(artworkHash: string | null | undefined): string | null {
  if (!artworkHash || typeof artworkHash !== 'string') return null;
  const normalized = artworkHash.trim().toLowerCase();
  if (!ARTWORK_HASH_RE.test(normalized)) return null;
  return `/api/media/artwork?hash=${encodeURIComponent(normalized)}`;
}

export function formatMediaTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '0:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSec = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSec}`;
  }
  return `${minutes}:${paddedSec}`;
}

export function computeInterpolatedPositionMs(
  state: RemoteMediaState | null | undefined,
  nowMs: number
): number | null {
  if (!state || typeof state.positionMs !== 'number' || !Number.isFinite(state.positionMs)) {
    return null;
  }
  const base = Math.max(0, Math.round(state.positionMs));
  const maxDur =
    typeof state.durationMs === 'number' && Number.isFinite(state.durationMs) && state.durationMs > 0
      ? Math.round(state.durationMs)
      : null;

  if (state.status !== 'playing') {
    return maxDur !== null ? Math.min(base, maxDur) : base;
  }
  const elapsed = Number.isFinite(nowMs) ? Math.max(0, Math.round(nowMs - state.updatedAt)) : 0;
  const next = base + elapsed;
  return maxDur !== null ? Math.min(next, maxDur) : next;
}

export function formatPlayerDisplayName(playerId: string): string {
  const trimmed = playerId.trim();
  if (!trimmed) return '';
  let cleaned = trimmed.replace(/^org\.mpris\.MediaPlayer2\./i, '');
  cleaned = cleaned.replace(/\.instance\d+$/i, '');
  cleaned = cleaned.replace(/\.exe$/i, '');
  if (cleaned.includes('!')) {
    const afterBang = cleaned.split('!').pop()?.trim();
    if (afterBang && afterBang.toLowerCase() !== 'app') {
      cleaned = afterBang;
    } else {
      cleaned = cleaned.split('!')[0].split('_')[0];
    }
  }
  if (/^[a-z0-9-]+\.[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(cleaned)) {
    const segments = cleaned.split('.').filter(Boolean);
    cleaned = segments[segments.length - 1] || cleaned;
  }
  if (!cleaned) return trimmed;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
