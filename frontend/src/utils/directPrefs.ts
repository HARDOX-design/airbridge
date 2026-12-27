export interface AutoAcceptPeerPref {
  id: string;
  label: string;
  addedAt: number;
}

const STORAGE_KEY = 'airbridge_direct_auto_accept_v1';
export const DIRECT_PREFS_CHANGED_EVENT = 'airbridge_direct_prefs_changed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function loadAutoAcceptPeers(): Record<string, AutoAcceptPeerPref> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, AutoAcceptPeerPref> = {};
    for (const entry of parsed) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue;
      out[entry.id] = {
        id: entry.id,
        label: typeof entry.label === 'string' && entry.label ? entry.label : 'LAN Device',
        addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function saveAutoAcceptPeers(entries: AutoAcceptPeerPref[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage quota errors
  }
  window.dispatchEvent(new CustomEvent(DIRECT_PREFS_CHANGED_EVENT));
}

export function isAutoAcceptPeer(peerId: string): boolean {
  if (!peerId) return false;
  return Boolean(loadAutoAcceptPeers()[peerId]);
}

export function setAutoAcceptPeer(peerId: string, label: string, enabled: boolean): void {
  if (!peerId) return;
  const current = loadAutoAcceptPeers();
  if (enabled) {
    current[peerId] = {
      id: peerId,
      label: label || current[peerId]?.label || 'LAN Device',
      addedAt: Date.now(),
    };
  } else {
    delete current[peerId];
  }
  saveAutoAcceptPeers(Object.values(current));
}
