import { sha256HexSync } from './sha256Sync.ts';

/**
 * Computes a deterministic 4-character uppercase hex tag from a device ID.
 * Works identically on plain HTTP LAN and HTTPS origins without WebCrypto.
 */
export function formatShortDeviceTag(deviceId: string | undefined | null): string {
  const clean = String(deviceId ?? '').trim();
  if (!clean) return '';
  return sha256HexSync(`ab-dev-v1\u001f${clean}`).slice(0, 4).toUpperCase();
}

/**
 * Builds a map of `deviceId -> 4-char uppercase hex tag` for items whose display
 * labels collide (case-insensitively). Unique display names are omitted so clean
 * device lists stay uncluttered.
 */
export function buildDuplicateDeviceTagMap<T>(
  items: readonly T[],
  getId: (item: T) => string | undefined | null,
  getLabel: (item: T) => string | undefined | null
): Map<string, string> {
  const idsByLabel = new Map<string, Set<string>>();
  for (const item of items) {
    const id = String(getId(item) ?? '').trim();
    const labelKey = String(getLabel(item) ?? '').trim().toLowerCase();
    if (!id || !labelKey) continue;
    let ids = idsByLabel.get(labelKey);
    if (!ids) {
      ids = new Set<string>();
      idsByLabel.set(labelKey, ids);
    }
    ids.add(id);
  }

  const tagMap = new Map<string, string>();
  for (const ids of idsByLabel.values()) {
    if (ids.size < 2) continue;
    for (const id of ids) {
      const tag = formatShortDeviceTag(id);
      if (tag) {
        tagMap.set(id, tag);
      }
    }
  }
  return tagMap;
}

/**
 * Appends a `#XXXX` collision tag to a display name when present.
 */
export function formatDisambiguatedDeviceName(
  name: string,
  collisionTag?: string | null
): string {
  const tag = String(collisionTag ?? '').trim();
  return tag ? `${name} #${tag}` : name;
}

/**
 * Computes a deterministic 6-digit Short Authentication String (SAS) formatted as "123 456"
 * from shared session fields so both devices display the exact same code to compare.
 */
export function computeVerificationCode(
  ...parts: Array<string | number | undefined | null>
): string {
  const payload = ['ab-sas-v1', ...parts.map((p) => String(p ?? '').trim())].join('\u001f');
  const hex = sha256HexSync(payload);
  const value = parseInt(hex.slice(0, 8), 16) >>> 0;
  const digits = String(value % 1_000_000).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/**
 * Computes the symmetric 6-digit verification code for a pairing approval request.
 * Both the requester and the host know the requester's deviceId; when HTTPS is active,
 * the server TLS certificate fingerprint is mixed in so a rogue certificate yields a mismatch.
 */
export function getPairingApprovalCode(
  deviceId: string | undefined | null,
  tlsFingerprint?: string | null
): string {
  const clean = String(deviceId ?? '').trim();
  if (!clean) return '';
  const normFp = String(tlsFingerprint ?? '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase();
  return computeVerificationCode('pair-approve', clean, normFp);
}

/**
 * Computes the symmetric 6-digit verification code for a Direct Drop transfer or batch offer.
 * Device IDs are sorted so sender and receiver always derive the exact same code.
 */
export function getDirectDropVerificationCode(params: {
  sessionId: string;
  myDeviceId: string;
  peerId: string;
  itemLabel: string;
  totalBytes: number;
  kind?: 'single' | 'batch';
}): string {
  const session = String(params.sessionId || '').trim();
  if (!session) return '';
  const pair = [String(params.myDeviceId || '').trim(), String(params.peerId || '').trim()].sort();
  return computeVerificationCode(
    params.kind === 'batch' ? 'direct-batch' : 'direct-drop',
    session,
    pair[0],
    pair[1],
    params.itemLabel,
    Math.max(0, Math.round(Number(params.totalBytes) || 0))
  );
}
