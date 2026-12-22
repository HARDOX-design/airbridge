const ABENC_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]); // "ABENC1"
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HEADER_BYTES = ABENC_MAGIC.length + SALT_BYTES + IV_BYTES; // 34 bytes
const GCM_TAG_BYTES = 16;
const PBKDF2_ITERATIONS = 310000;
const PROGRESS_THROTTLE_MS = 100;

export interface DownloadProgress {
  loaded: number;
  total: number;
  percent: number | null;
}

export function isWebCryptoAvailable(): boolean {
  return Boolean(
    typeof crypto !== 'undefined' &&
      crypto.subtle &&
      typeof crypto.getRandomValues === 'function'
  );
}

export function isEncryptedPayloadFilename(filename: string): boolean {
  return String(filename || '').trim().toLowerCase().endsWith('.abenc');
}

function encodeFileMetadata(file: File): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      name: file.name || 'file',
      mimeType: file.type || 'application/octet-stream',
    })
  );
}

/**
 * Returns the exact byte length of a file after ABENC1 AES-256-GCM encryption
 * (34-byte header + 4-byte metadata length + JSON metadata + plaintext + 16-byte GCM tag).
 * Files already ending in `.abenc` are not re-encrypted.
 */
export function getEncryptedFileSize(file: File): number {
  if (isEncryptedPayloadFilename(file.name)) {
    return file.size || 0;
  }
  const metaBytes = encodeFileMetadata(file);
  return HEADER_BYTES + 4 + metaBytes.byteLength + (file.size || 0) + GCM_TAG_BYTES;
}

async function buildPlaintextFrame(
  file: File,
  metaBytes: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const plaintextFrame = new Uint8Array(4 + metaBytes.length + fileBytes.length);
  const view = new DataView(plaintextFrame.buffer);
  view.setUint32(0, metaBytes.length, false);
  plaintextFrame.set(metaBytes, 4);
  plaintextFrame.set(fileBytes, 4 + metaBytes.length);
  return plaintextFrame;
}

export function stripEncryptedExtension(filename: string): string {
  const trimmed = String(filename || '').trim();
  if (trimmed.toLowerCase().endsWith('.abenc') && trimmed.length > 6) {
    return trimmed.slice(0, -6);
  }
  return trimmed;
}

export function buildHttpsSwitchUrl(
  httpsPort?: number | null,
  loc?: Pick<Location, 'hostname' | 'pathname' | 'search' | 'hash'>
): string | null {
  const port = Number(httpsPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const targetLoc = loc || (typeof window !== 'undefined' ? window.location : null);
  if (!targetLoc || !targetLoc.hostname) {
    return null;
  }
  const rawHost = targetLoc.hostname;
  const formattedHost =
    rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const pathname = targetLoc.pathname || '/';
  const search = targetLoc.search || '';
  const hash = targetLoc.hash || '';
  return `https://${formattedHost}:${port}${pathname}${search}${hash}`;
}

export async function readResponseWithProgress(
  response: Response,
  fallbackTotalBytes?: number,
  onProgress?: (progress: DownloadProgress) => void
): Promise<Uint8Array<ArrayBuffer>> {
  const headerLen = Number(response.headers.get('content-length'));
  const total =
    Number.isFinite(headerLen) && headerLen > 0
      ? headerLen
      : Number.isFinite(fallbackTotalBytes) && (fallbackTotalBytes as number) > 0
        ? (fallbackTotalBytes as number)
        : 0;

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = new Uint8Array(await response.arrayBuffer());
    const finalTotal = total || buf.byteLength;
    onProgress?.({
      loaded: buf.byteLength,
      total: finalTotal,
      percent: finalTotal > 0 ? 100 : null,
    });
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const initialPercent = total > 0 ? 0 : null;
  let lastEmitAt = nowMs();
  let lastEmittedPercent: number | null = initialPercent;
  let pendingTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (pendingTimer !== null) {
      globalThis.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const emitProgressIfChanged = (now: number) => {
    if (!onProgress) return;
    const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
    if (percent === null || lastEmittedPercent === null || percent !== lastEmittedPercent) {
      lastEmitAt = now;
      lastEmittedPercent = percent;
      onProgress({
        loaded,
        total,
        percent,
      });
    }
  };

  onProgress?.({
    loaded: 0,
    total,
    percent: initialPercent,
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        if (onProgress) {
          const now = nowMs();
          const elapsed = now - lastEmitAt;
          if (elapsed >= PROGRESS_THROTTLE_MS) {
            clearPendingTimer();
            emitProgressIfChanged(now);
          } else if (pendingTimer === null) {
            const delayMs = Math.min(PROGRESS_THROTTLE_MS, Math.max(0, PROGRESS_THROTTLE_MS - elapsed));
            pendingTimer = globalThis.setTimeout(() => {
              pendingTimer = null;
              emitProgressIfChanged(nowMs());
            }, delayMs);
          }
        }
      }
    }
  } finally {
    clearPendingTimer();
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const finalTotal = total || loaded;
  onProgress?.({
    loaded,
    total: finalTotal,
    percent: finalTotal > 0 ? 100 : null,
  });

  return merged;
}

async function deriveAesGcmKey(
  passphrase: string,
  salt: Uint8Array,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const saltView = new Uint8Array(salt);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltView,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage
  );
}

/**
 * Encrypts a File locally in the browser using PBKDF2-SHA256 + AES-256-GCM.
 * Original filename and MIME type are packed inside the authenticated ciphertext
 * so zero plaintext bytes or metadata leave the browser.
 */
export async function encryptFileAesGcm(file: File, passphrase: string): Promise<File> {
  const cleanPass = passphrase;
  if (!cleanPass) {
    throw new Error('Enter a passphrase to encrypt this file');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = new Uint8Array(HEADER_BYTES);
  header.set(ABENC_MAGIC, 0);
  header.set(salt, ABENC_MAGIC.length);
  header.set(iv, ABENC_MAGIC.length + SALT_BYTES);

  const key = await deriveAesGcmKey(cleanPass, salt, ['encrypt']);
  const metaBytes = encodeFileMetadata(file);
  const plaintextFrame = await buildPlaintextFrame(file, metaBytes);

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(iv),
      additionalData: header,
      tagLength: 128,
    },
    key,
    plaintextFrame
  );

  const encryptedName = isEncryptedPayloadFilename(file.name)
    ? file.name
    : `${file.name || 'file'}.abenc`;

  return new File([header, ciphertext], encryptedName, {
    type: 'application/octet-stream',
    lastModified: Date.now(),
  });
}

export interface DecryptedPayload {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * Decrypts an ABENC1 AES-256-GCM payload and returns original filename, MIME type, and bytes.
 */
export async function decryptBufferAesGcm(
  encryptedInput: ArrayBuffer | Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName = 'decrypted-file'
): Promise<DecryptedPayload> {
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }

  const raw = encryptedInput instanceof Uint8Array ? encryptedInput : new Uint8Array(encryptedInput);
  if (raw.byteLength < HEADER_BYTES + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  for (let i = 0; i < ABENC_MAGIC.length; i++) {
    if (raw[i] !== ABENC_MAGIC[i]) {
      throw new Error('Unsupported encrypted file format');
    }
  }

  const header = raw.subarray(0, HEADER_BYTES);
  const salt = raw.subarray(ABENC_MAGIC.length, ABENC_MAGIC.length + SALT_BYTES);
  const iv = raw.subarray(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
  const ciphertext = raw.subarray(HEADER_BYTES);

  let decrypted: ArrayBuffer;
  try {
    const key = await deriveAesGcmKey(passphrase, salt, ['decrypt']);
    decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      ciphertext
    );
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }

  const plainBytes = new Uint8Array(decrypted);
  if (plainBytes.byteLength < 4) {
    throw new Error('Corrupted encrypted metadata');
  }

  const metaLen = new DataView(plainBytes.buffer, plainBytes.byteOffset, 4).getUint32(0, false);
  if (metaLen > plainBytes.byteLength - 4 || metaLen > 64 * 1024) {
    throw new Error('Corrupted encrypted metadata length');
  }

  let parsedName = fallbackName.replace(/\.abenc$/i, '') || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  try {
    const metaStr = new TextDecoder().decode(plainBytes.subarray(4, 4 + metaLen));
    const meta = JSON.parse(metaStr);
    if (typeof meta?.name === 'string' && meta.name.trim()) {
      parsedName = meta.name.trim();
    }
    if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
      parsedMime = meta.mimeType.trim();
    }
  } catch {
    // Keep sanitized fallback metadata if JSON parse fails
  }

  return {
    name: parsedName,
    mimeType: parsedMime,
    bytes: plainBytes.subarray(4 + metaLen),
  };
}
