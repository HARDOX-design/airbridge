export const TLS_VISUAL_GRID_SIZE = 4;
export const TLS_VISUAL_CELL_COUNT = TLS_VISUAL_GRID_SIZE * TLS_VISUAL_GRID_SIZE;

export const TLS_VISUAL_ICON_KEYS = [
  'shield',
  'lock',
  'key',
  'compass',
  'anchor',
  'flame',
  'star',
  'heart',
  'sun',
  'moon',
  'cloud',
  'zap',
  'feather',
  'gem',
  'leaf',
  'bell',
] as const;

export type TlsVisualIconKey = (typeof TLS_VISUAL_ICON_KEYS)[number];

export const TLS_VISUAL_COLOR_TOKENS = [
  'blue',
  'emerald',
  'amber',
  'rose',
  'violet',
  'cyan',
  'orange',
  'teal',
] as const;

export type TlsVisualColorToken = (typeof TLS_VISUAL_COLOR_TOKENS)[number];

export interface TlsVisualCell {
  index: number;
  row: number;
  col: number;
  icon: TlsVisualIconKey;
  color: TlsVisualColorToken;
}

const HEX_ONLY_RE = /^[0-9a-f]+$/;
const SEPARATOR_RE = /[\s:-]+/g;

/**
 * Strips whitespace, colons, and hyphens and normalizes hex digits to lowercase.
 * Returns an empty string when the input is empty or not pure hex after stripping separators.
 */
export function normalizeTlsFingerprintHex(fingerprint: string | null | undefined): string {
  if (typeof fingerprint !== 'string') return '';
  const stripped = fingerprint.replace(SEPARATOR_RE, '').toLowerCase();
  if (!stripped || !HEX_ONLY_RE.test(stripped)) {
    return '';
  }
  return stripped;
}

function decodeSeedBytes(fingerprint: string): Uint8Array {
  const normalizedHex = normalizeTlsFingerprintHex(fingerprint);
  if (normalizedHex.length >= 2) {
    const paddedHex = normalizedHex.length % 2 === 1 ? `${normalizedHex}0` : normalizedHex;
    const bytes = new Uint8Array(paddedHex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(paddedHex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  // Fallback for non-hex or single-nibble test stubs: deterministically UTF-8 encode trimmed lowercase text
  const normalizedText = fingerprint.trim().toLowerCase();
  return new TextEncoder().encode(normalizedText);
}

/**
 * Expands or folds arbitrary seed bytes into exactly 32 deterministic bytes
 * so full 32-byte SHA-256 digests retain all 256 bits and short fixtures still
 * produce a well-distributed 4x4 pattern.
 */
function derive32Bytes(seed: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);

  if (seed.length >= 32) {
    out.set(seed.subarray(0, 32));
    // Fold any trailing bytes beyond 32 into the output via XOR
    for (let i = 32; i < seed.length; i++) {
      out[i % 32] ^= seed[i];
    }
    return out;
  }

  // Copy available bytes and deterministically mix cycled bytes for remaining slots
  for (let i = 0; i < seed.length; i++) {
    out[i] = seed[i];
  }

  let acc = 0x811c9dc5; // FNV-1a 32-bit offset basis
  for (let i = 0; i < seed.length; i++) {
    acc ^= seed[i];
    acc = Math.imul(acc, 0x01000193) >>> 0;
  }

  for (let i = seed.length; i < 32; i++) {
    const src = seed[i % seed.length];
    acc ^= src ^ ((i + 1) * 0x9e);
    acc = Math.imul(acc, 0x01000193) >>> 0;
    out[i] = ((acc >>> ((i % 4) * 8)) ^ src ^ (i * 31)) & 0xff;
  }

  return out;
}

/**
 * Maps a raw TLS certificate fingerprint into 16 deterministic cells for a 4x4 visual grid.
 * Returns an empty array when the fingerprint is absent or whitespace-only.
 */
export function buildTlsVisualFingerprint(
  fingerprint: string | null | undefined,
): TlsVisualCell[] {
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
    return [];
  }

  const seed = decodeSeedBytes(fingerprint);
  if (seed.length === 0) {
    return [];
  }

  const bytes = derive32Bytes(seed);
  const cells: TlsVisualCell[] = [];

  for (let index = 0; index < TLS_VISUAL_CELL_COUNT; index++) {
    const b0 = bytes[index * 2];
    const b1 = bytes[index * 2 + 1];
    // Mix all 8 bits of each byte with cell position so any single-bit change affects the grid
    // and repeated-nibble bytes (e.g. AA, BB, 00, 11) still map to distinct icons and colors
    const iconIdx =
      ((b0 + (b0 >>> 4) * 3 + index * 7) & 0x0f) % TLS_VISUAL_ICON_KEYS.length;
    const colorIdx =
      ((b1 + (b1 >>> 3) * 3 + (b1 >>> 6) * 5 + index * 3) & 0x07) %
      TLS_VISUAL_COLOR_TOKENS.length;

    cells.push({
      index,
      row: Math.floor(index / TLS_VISUAL_GRID_SIZE),
      col: index % TLS_VISUAL_GRID_SIZE,
      icon: TLS_VISUAL_ICON_KEYS[iconIdx],
      color: TLS_VISUAL_COLOR_TOKENS[colorIdx],
    });
  }

  return cells;
}
