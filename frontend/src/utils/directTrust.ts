export interface TrustedDirectPeer {
  deviceId: string;
  name: string;
  addedAt: number;
}

const STORAGE_KEY = 'airbridge_direct_trust_v1';
export const DIRECT_TRUST_CHANGED_EVENT = 'airbridge_direct_trust_changed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function loadTrustedDirectPeers(): Record<string, TrustedDirectPeer> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, TrustedDirectPeer> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!isRecord(val)) continue;
      const deviceId = typeof val.deviceId === 'string' && val.deviceId ? val.deviceId : key;
      if (!deviceId) continue;
      out[deviceId] = {
        deviceId,
        name: typeof val.name === 'string' && val.name ? val.name : 'LAN Device',
        addedAt: typeof val.addedAt === 'number' ? val.addedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function saveTrustedDirectPeers(map: Record<string, TrustedDirectPeer>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
  window.dispatchEvent(new CustomEvent(DIRECT_TRUST_CHANGED_EVENT));
}

export function isTrustedDirectPeer(deviceId: string): boolean {
  if (!deviceId) return false;
  return Boolean(loadTrustedDirectPeers()[deviceId]);
}

export function setTrustedDirectPeer(deviceId: string, name: string, trusted: boolean): void {
  if (!deviceId) return;
  const current = loadTrustedDirectPeers();
  if (trusted) {
    current[deviceId] = {
      deviceId,
      name: name || current[deviceId]?.name || 'LAN Device',
      addedAt: Date.now(),
    };
  } else {
    delete current[deviceId];
  }
  saveTrustedDirectPeers(current);
}

/**
 * Returns the plain-HTTP LAN URL when opened on a non-loopback HTTPS origin,
 * letting users switch to lower-overhead HTTP fast mode for trusted LAN transfers.
 */
export function buildHttpFastModeUrl(httpPort?: number | null): string | null {
  if (typeof window === 'undefined') return null;
  if (!httpPort || !Number.isFinite(httpPort) || httpPort <= 0) return null;
  const { protocol, hostname, pathname, search, hash } = window.location;
  if (protocol !== 'https:') return null;
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return null;
  const formattedHost = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `http://${formattedHost}:${httpPort}${pathname}${search}${hash}`;
}
