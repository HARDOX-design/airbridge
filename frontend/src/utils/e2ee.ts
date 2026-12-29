const ABENC1_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]); // "ABENC1"
const ABENC2_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x32]); // "ABENC2"
const SALT_BYTES = 16;
const IV_BYTES = 12;
const ABENC1_HEADER_BYTES = ABENC1_MAGIC.length + SALT_BYTES + IV_BYTES; // 34 bytes
export const ABENC2_HEADER_BYTES = ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES + 4; // 38 bytes
const GCM_TAG_BYTES = 16;
const PBKDF2_ITERATIONS = 310000;
const PROGRESS_THROTTLE_MS = 100;
export const ABENC2_DEFAULT_CHUNK_SIZE = 1024 * 1024; // 1 MiB plaintext per AEAD frame
const ABENC2_MIN_CHUNK_SIZE = 1024; // 1 KiB minimum (supports compact test vectors)
const ABENC2_MAX_CHUNK_SIZE = 64 * 1024 * 1024; // 64 MiB safety cap
const ABENC2_MAX_METADATA_BYTES = 64 * 1024; // 64 KiB metadata safety cap

export type AbencFormat = 'ABENC1' | 'ABENC2';

export interface DownloadProgress {
  loaded: number;
  total: number;
  percent: number | null;
}

export interface Abenc2EncryptionSession {
  readonly header: Uint8Array<ArrayBuffer>;
  readonly prefixBytes: Uint8Array<ArrayBuffer>;
  readonly baseNonce: Uint8Array<ArrayBuffer>;
  readonly plaintextChunkSize: number;
  readonly encryptedFrameSize: number;
  readonly plainFileSize: number;
  readonly totalEncryptedSize: number;
  readonly numDataChunks: number;
  readonly encryptedName: string;
  readonly key: CryptoKey;
}

export interface Abenc2DecryptStreamHeader {
  readonly header: Uint8Array<ArrayBuffer>;
  readonly baseNonce: Uint8Array<ArrayBuffer>;
  readonly plaintextChunkSize: number;
  readonly encryptedFrameSize: number;
  readonly prefixBytesLength: number;
  readonly key: CryptoKey;
  readonly name: string;
  readonly mimeType: string;
}

export interface OpenedAbenc2DecryptStream {
  readonly name: string;
  readonly mimeType: string;
  readonly expectedPlaintextSize: number | null;
  readonly plaintextStream: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly cancel: () => Promise<void>;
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

export function detectAbencFormat(bytes: Uint8Array): AbencFormat | null {
  if (bytes.byteLength < ABENC1_MAGIC.length) {
    return null;
  }
  let isV1 = true;
  let isV2 = true;
  for (let i = 0; i < ABENC1_MAGIC.length; i++) {
    if (bytes[i] !== ABENC1_MAGIC[i]) isV1 = false;
    if (bytes[i] !== ABENC2_MAGIC[i]) isV2 = false;
  }
  if (isV2) return 'ABENC2';
  if (isV1) return 'ABENC1';
  return null;
}

function encodeFileMetadata(file: File): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify({
      name: file.name || 'file',
      mimeType: file.type || 'application/octet-stream',
    })
  );
}

function parseFileMetadata(
  metaBytes: Uint8Array,
  fallbackName: string
): { name: string; mimeType: string } {
  let parsedName = fallbackName.replace(/\.abenc$/i, '') || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  try {
    const metaStr = new TextDecoder().decode(metaBytes);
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
  return { name: parsedName, mimeType: parsedMime };
}

function validateAbenc2ChunkSize(chunkSize: number): number {
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < ABENC2_MIN_CHUNK_SIZE ||
    chunkSize > ABENC2_MAX_CHUNK_SIZE
  ) {
    throw new Error('Invalid ABENC2 chunk size');
  }
  return chunkSize;
}

function deriveAbenc2ChunkNonce(
  baseNonce: Uint8Array,
  chunkIndex: number
): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(IV_BYTES);
  nonce.set(baseNonce);
  let idx = BigInt(chunkIndex);
  for (let i = IV_BYTES - 1; i >= 4; i--) {
    nonce[i] ^= Number(idx & 0xffn);
    idx >>= 8n;
  }
  return nonce;
}

function buildAbenc2Aad(
  header: Uint8Array,
  chunkIndex: number,
  isFinal: boolean
): Uint8Array<ArrayBuffer> {
  const aad = new Uint8Array(ABENC2_HEADER_BYTES + 8 + 1);
  aad.set(header, 0);
  const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
  view.setBigUint64(ABENC2_HEADER_BYTES, BigInt(chunkIndex), false);
  aad[ABENC2_HEADER_BYTES + 8] = isFinal ? 1 : 0;
  return aad;
}

function computeAbenc2ExpectedPlaintextSize(
  totalCiphertextBytes: number,
  prefixBytesLength: number,
  encryptedFrameSize: number
): number | null {
  if (!Number.isFinite(totalCiphertextBytes) || totalCiphertextBytes <= prefixBytesLength) {
    return null;
  }
  const remainingCipherBytes = totalCiphertextBytes - prefixBytesLength;
  if (remainingCipherBytes < GCM_TAG_BYTES) {
    return null;
  }
  const numDataChunks = Math.max(1, Math.ceil(remainingCipherBytes / encryptedFrameSize));
  const plainSize = remainingCipherBytes - numDataChunks * GCM_TAG_BYTES;
  return plainSize >= 0 ? plainSize : null;
}

/**
 * Returns the exact byte length of a file after ABENC2 chunked AES-256-GCM encryption:
 * 38-byte header + 4-byte metadata ciphertext length + encrypted metadata frame
 * + plaintext bytes + 16-byte GCM tag per data chunk (at least 1 data chunk).
 * Files already ending in `.abenc` are not re-encrypted.
 */
export function getEncryptedFileSize(
  file: File,
  plaintextChunkSize = ABENC2_DEFAULT_CHUNK_SIZE
): number {
  if (isEncryptedPayloadFilename(file.name)) {
    return file.size || 0;
  }
  const chunkSize = validateAbenc2ChunkSize(plaintextChunkSize);
  const metaBytes = encodeFileMetadata(file);
  const plainSize = file.size || 0;
  const numDataChunks = Math.max(1, Math.ceil(plainSize / chunkSize));
  return (
    ABENC2_HEADER_BYTES +
    4 +
    metaBytes.byteLength +
    GCM_TAG_BYTES +
    plainSize +
    numDataChunks * GCM_TAG_BYTES
  );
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

  return readStreamWithProgress(response.body.getReader(), total, undefined, onProgress);
}

export async function readStreamWithProgress(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  totalBytes: number,
  initialChunks?: Uint8Array[],
  onProgress?: (progress: DownloadProgress) => void
): Promise<Uint8Array<ArrayBuffer>> {
  const total = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  if (initialChunks) {
    for (const chunk of initialChunks) {
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
        loaded += chunk.byteLength;
      }
    }
  }

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const initialPercent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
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
    loaded,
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
 * Initializes a lightweight ABENC2 encryption session (fresh salt + base nonce,
 * derived CryptoKey, and encrypted metadata frame 0) without reading file contents.
 * Retained in memory (<1 KB) to support on-the-fly chunked upload and pause/resume.
 */
export async function createAbenc2EncryptionSession(
  file: File,
  passphrase: string,
  plaintextChunkSize = ABENC2_DEFAULT_CHUNK_SIZE
): Promise<Abenc2EncryptionSession> {
  const cleanPass = passphrase;
  if (!cleanPass) {
    throw new Error('Enter a passphrase to encrypt this file');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }

  const chunkSize = validateAbenc2ChunkSize(plaintextChunkSize);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const baseNonce = crypto.getRandomValues(new Uint8Array(IV_BYTES));

  const header = new Uint8Array(ABENC2_HEADER_BYTES);
  header.set(ABENC2_MAGIC, 0);
  header.set(salt, ABENC2_MAGIC.length);
  header.set(baseNonce, ABENC2_MAGIC.length + SALT_BYTES);
  new DataView(header.buffer).setUint32(ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES, chunkSize, false);

  const key = await deriveAesGcmKey(cleanPass, salt, ['encrypt']);
  const metaBytes = encodeFileMetadata(file);
  const metaCipherBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: deriveAbenc2ChunkNonce(baseNonce, 0),
      additionalData: buildAbenc2Aad(header, 0, false),
      tagLength: 128,
    },
    key,
    metaBytes
  );
  const metaCipherBytes = new Uint8Array(metaCipherBuf);

  const prefixBytes = new Uint8Array(ABENC2_HEADER_BYTES + 4 + metaCipherBytes.byteLength);
  prefixBytes.set(header, 0);
  new DataView(prefixBytes.buffer).setUint32(
    ABENC2_HEADER_BYTES,
    metaCipherBytes.byteLength,
    false
  );
  prefixBytes.set(metaCipherBytes, ABENC2_HEADER_BYTES + 4);

  const plainFileSize = file.size || 0;
  const numDataChunks = Math.max(1, Math.ceil(plainFileSize / chunkSize));
  const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
  const totalEncryptedSize =
    prefixBytes.byteLength + plainFileSize + numDataChunks * GCM_TAG_BYTES;
  const encryptedName = isEncryptedPayloadFilename(file.name)
    ? file.name
    : `${file.name || 'file'}.abenc`;

  return {
    header,
    prefixBytes,
    baseNonce,
    plaintextChunkSize: chunkSize,
    encryptedFrameSize,
    plainFileSize,
    totalEncryptedSize,
    numDataChunks,
    encryptedName,
    key,
  };
}

/**
 * Encrypts the exact ABENC2 ciphertext bytes corresponding to virtual byte range [start, end)
 * of the encrypted output. Reads only the overlapping plaintext chunks via `file.slice()` so
 * full files are never loaded into RAM, while aligning cleanly to server upload chunk boundaries.
 */
export async function encryptAbenc2Range(
  file: File,
  session: Abenc2EncryptionSession,
  start: number,
  end: number
): Promise<Blob> {
  const clampedStart = Math.max(0, Math.min(session.totalEncryptedSize, start));
  const clampedEnd = Math.max(clampedStart, Math.min(session.totalEncryptedSize, end));
  const parts: Uint8Array<ArrayBuffer>[] = [];

  const prefixLen = session.prefixBytes.byteLength;
  if (clampedStart < prefixLen) {
    const prefixEnd = Math.min(clampedEnd, prefixLen);
    parts.push(session.prefixBytes.slice(clampedStart, prefixEnd));
  }

  if (clampedEnd > prefixLen) {
    const dataStart = Math.max(clampedStart, prefixLen) - prefixLen;
    const dataEnd = clampedEnd - prefixLen;
    const firstFrame = Math.floor(dataStart / session.encryptedFrameSize);
    const lastFrame = Math.min(
      session.numDataChunks - 1,
      Math.floor((dataEnd - 1) / session.encryptedFrameSize)
    );

    for (let frameIdx = firstFrame; frameIdx <= lastFrame; frameIdx++) {
      const plainStart = frameIdx * session.plaintextChunkSize;
      const plainEnd = Math.min(session.plainFileSize, plainStart + session.plaintextChunkSize);
      const plainBuf =
        plainEnd > plainStart
          ? await file.slice(plainStart, plainEnd).arrayBuffer()
          : new ArrayBuffer(0);
      const isFinal = frameIdx === session.numDataChunks - 1;
      const cipherBuf = await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: deriveAbenc2ChunkNonce(session.baseNonce, frameIdx + 1),
          additionalData: buildAbenc2Aad(session.header, frameIdx + 1, isFinal),
          tagLength: 128,
        },
        session.key,
        plainBuf
      );
      const cipherBytes = new Uint8Array(cipherBuf);
      const frameGlobalStart = frameIdx * session.encryptedFrameSize;
      const sliceStart = Math.max(0, dataStart - frameGlobalStart);
      const sliceEnd = Math.min(cipherBytes.byteLength, dataEnd - frameGlobalStart);
      parts.push(
        sliceStart === 0 && sliceEnd === cipherBytes.byteLength
          ? cipherBytes
          : cipherBytes.slice(sliceStart, sliceEnd)
      );
    }
  }

  return new Blob(parts, { type: 'application/octet-stream' });
}

/**
 * Encrypts a File locally in the browser using ABENC2 chunked PBKDF2-SHA256 + AES-256-GCM.
 * Original filename and MIME type are packed inside authenticated Frame 0
 * so zero plaintext bytes or metadata leave the browser.
 */
export async function encryptFileAesGcm(
  file: File,
  passphrase: string,
  plaintextChunkSize = ABENC2_DEFAULT_CHUNK_SIZE
): Promise<File> {
  const session = await createAbenc2EncryptionSession(file, passphrase, plaintextChunkSize);
  const blob = await encryptAbenc2Range(file, session, 0, session.totalEncryptedSize);
  return new File([blob], session.encryptedName, {
    type: 'application/octet-stream',
    lastModified: Date.now(),
  });
}

export interface DecryptedPayload {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

async function decryptAbenc1Buffer(
  raw: Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName: string
): Promise<DecryptedPayload> {
  if (raw.byteLength < ABENC1_HEADER_BYTES + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const header = raw.subarray(0, ABENC1_HEADER_BYTES);
  const salt = raw.subarray(ABENC1_MAGIC.length, ABENC1_MAGIC.length + SALT_BYTES);
  const iv = raw.subarray(ABENC1_MAGIC.length + SALT_BYTES, ABENC1_HEADER_BYTES);
  const ciphertext = raw.subarray(ABENC1_HEADER_BYTES);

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
  if (metaLen > plainBytes.byteLength - 4 || metaLen > ABENC2_MAX_METADATA_BYTES) {
    throw new Error('Corrupted encrypted metadata length');
  }

  const { name, mimeType } = parseFileMetadata(
    plainBytes.subarray(4, 4 + metaLen),
    fallbackName
  );

  return {
    name,
    mimeType,
    bytes: plainBytes.subarray(4 + metaLen),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export type Abenc2PreflightKey = Pick<Abenc2DecryptStreamHeader, 'header' | 'key'>;

export async function parseAndAuthenticateAbenc2Prefix(
  prefixView: Uint8Array,
  passphrase: string,
  fallbackName: string,
  preflightKey?: Abenc2PreflightKey | null
): Promise<Abenc2DecryptStreamHeader> {
  if (prefixView.byteLength < ABENC2_HEADER_BYTES + 4) {
    throw new Error('Invalid or truncated encrypted payload');
  }
  const header = prefixView.slice(0, ABENC2_HEADER_BYTES);
  const salt = header.subarray(ABENC2_MAGIC.length, ABENC2_MAGIC.length + SALT_BYTES);
  const baseNonce = header.slice(
    ABENC2_MAGIC.length + SALT_BYTES,
    ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES
  );
  const chunkSize = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(
    ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
    false
  );
  validateAbenc2ChunkSize(chunkSize);

  const metaCipherLen = new DataView(
    prefixView.buffer,
    prefixView.byteOffset + ABENC2_HEADER_BYTES,
    4
  ).getUint32(0, false);
  if (
    metaCipherLen < GCM_TAG_BYTES ||
    metaCipherLen > ABENC2_MAX_METADATA_BYTES + GCM_TAG_BYTES
  ) {
    throw new Error('Corrupted encrypted metadata length');
  }

  const prefixBytesLength = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
  if (prefixView.byteLength < prefixBytesLength) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const metaCipherBytes = prefixView.slice(ABENC2_HEADER_BYTES + 4, prefixBytesLength);
  const canReusePreflightKey = Boolean(
    preflightKey &&
      preflightKey.header.byteLength >= ABENC2_MAGIC.length + SALT_BYTES &&
      bytesEqual(
        preflightKey.header.subarray(ABENC2_MAGIC.length, ABENC2_MAGIC.length + SALT_BYTES),
        salt
      )
  );
  let key: CryptoKey;
  let metaPlainBuf: ArrayBuffer;
  try {
    key = canReusePreflightKey
      ? preflightKey!.key
      : await deriveAesGcmKey(passphrase, salt, ['decrypt']);
    metaPlainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: deriveAbenc2ChunkNonce(baseNonce, 0),
        additionalData: buildAbenc2Aad(header, 0, false),
        tagLength: 128,
      },
      key,
      metaCipherBytes
    );
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }

  const { name, mimeType } = parseFileMetadata(new Uint8Array(metaPlainBuf), fallbackName);

  return {
    header,
    baseNonce,
    plaintextChunkSize: chunkSize,
    encryptedFrameSize: chunkSize + GCM_TAG_BYTES,
    prefixBytesLength,
    key,
    name,
    mimeType,
  };
}

/**
 * Creates a streaming TransformStream that decrypts sequential ABENC2 data frames
 * (after the header and Frame 0 have already been authenticated).
 * Uses a 1-byte lookahead so the final-chunk AAD flag is verified on EOF and
 * truncated, reordered, duplicated, or tampered chunks fail authentication.
 */
export function createAbenc2DecryptTransformStream(
  session: Abenc2DecryptStreamHeader
): TransformStream<Uint8Array, Uint8Array<ArrayBuffer>> {
  const { header, baseNonce, encryptedFrameSize, key } = session;
  let bufferedChunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let nextChunkIndex = 1;

  const takeBytes = (count: number): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count && bufferedChunks.length > 0) {
      const head = bufferedChunks[0];
      const needed = count - offset;
      if (head.byteLength <= needed) {
        out.set(head, offset);
        offset += head.byteLength;
        bufferedChunks.shift();
      } else {
        out.set(head.subarray(0, needed), offset);
        bufferedChunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    bufferedBytes -= count;
    return out;
  };

  const decryptFrame = async (
    frameBytes: Uint8Array<ArrayBuffer>,
    isFinal: boolean
  ): Promise<Uint8Array<ArrayBuffer>> => {
    const chunkIndex = nextChunkIndex++;
    try {
      const plainBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: deriveAbenc2ChunkNonce(baseNonce, chunkIndex),
          additionalData: buildAbenc2Aad(header, chunkIndex, isFinal),
          tagLength: 128,
        },
        key,
        frameBytes
      );
      return new Uint8Array(plainBuf);
    } catch {
      throw new Error('Incorrect passphrase or tampered encrypted file');
    }
  };

  return new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    async transform(chunk, controller) {
      if (!chunk || chunk.byteLength === 0) return;
      bufferedChunks.push(chunk);
      bufferedBytes += chunk.byteLength;

      // Keep at least 1 byte lookahead so we only decrypt with isFinal=false
      // when more ciphertext bytes are guaranteed to follow.
      while (bufferedBytes > encryptedFrameSize) {
        const frame = takeBytes(encryptedFrameSize);
        const plain = await decryptFrame(frame, false);
        if (plain.byteLength > 0) {
          controller.enqueue(plain);
        }
      }
    },
    async flush(controller) {
      if (bufferedBytes < GCM_TAG_BYTES || bufferedBytes > encryptedFrameSize) {
        bufferedChunks = [];
        bufferedBytes = 0;
        throw new Error('Invalid or truncated encrypted payload');
      }
      const finalFrame = takeBytes(bufferedBytes);
      const plain = await decryptFrame(finalFrame, true);
      if (plain.byteLength > 0) {
        controller.enqueue(plain);
      }
    },
  });
}

/**
 * Opens an ABENC2 streaming decryptor from an already-peaked response reader.
 * Authenticates the header and Frame 0 before streaming any data chunks; if the
 * passphrase is wrong or Frame 0 is tampered, the reader is cancelled immediately
 * without downloading the remaining ciphertext body.
 */
export async function openAbenc2DecryptStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initialBytes: Uint8Array,
  passphrase: string,
  fallbackName = 'decrypted-file',
  totalCiphertextBytes = 0,
  onProgress?: (progress: DownloadProgress) => void,
  preflightKey?: Abenc2PreflightKey | null
): Promise<OpenedAbenc2DecryptStream> {
  if (!passphrase) {
    await reader.cancel().catch(() => {});
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    await reader.cancel().catch(() => {});
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }

  let prefixChunks: Uint8Array[] = initialBytes.byteLength > 0 ? [initialBytes] : [];
  let prefixBuffered = initialBytes.byteLength;

  const mergePrefixChunks = (): Uint8Array<ArrayBuffer> => {
    const merged = new Uint8Array(prefixBuffered);
    let offset = 0;
    for (const c of prefixChunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return merged;
  };

  const readUntilAtLeast = async (needed: number): Promise<void> => {
    while (prefixBuffered < needed) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error('Invalid or truncated encrypted payload');
      }
      if (value && value.byteLength > 0) {
        prefixChunks.push(value);
        prefixBuffered += value.byteLength;
      }
    }
  };

  let session: Abenc2DecryptStreamHeader;
  let leftover: Uint8Array<ArrayBuffer>;
  try {
    await readUntilAtLeast(ABENC2_HEADER_BYTES + 4);
    const headerPlusLen = mergePrefixChunks();
    if (detectAbencFormat(headerPlusLen) !== 'ABENC2') {
      throw new Error('Unsupported encrypted file format');
    }
    const metaCipherLen = new DataView(
      headerPlusLen.buffer,
      headerPlusLen.byteOffset + ABENC2_HEADER_BYTES,
      4
    ).getUint32(0, false);
    if (
      metaCipherLen < GCM_TAG_BYTES ||
      metaCipherLen > ABENC2_MAX_METADATA_BYTES + GCM_TAG_BYTES
    ) {
      throw new Error('Corrupted encrypted metadata length');
    }
    const totalPrefixNeeded = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
    if (prefixBuffered < totalPrefixNeeded) {
      prefixChunks = [headerPlusLen];
      await readUntilAtLeast(totalPrefixNeeded);
    }
    const fullPrefixBuf =
      prefixChunks.length === 1 && prefixChunks[0] === headerPlusLen
        ? headerPlusLen
        : mergePrefixChunks();

    session = await parseAndAuthenticateAbenc2Prefix(
      fullPrefixBuf,
      passphrase,
      fallbackName,
      preflightKey
    );
    leftover =
      fullPrefixBuf.byteLength > session.prefixBytesLength
        ? fullPrefixBuf.slice(session.prefixBytesLength)
        : new Uint8Array(0);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  const total = Number.isFinite(totalCiphertextBytes) && totalCiphertextBytes > 0
    ? totalCiphertextBytes
    : 0;
  let loadedCipherBytes = session.prefixBytesLength;
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let lastEmitAt = nowMs();
  let lastEmittedPercent: number | null = total > 0
    ? Math.min(100, Math.round((loadedCipherBytes / total) * 100))
    : null;

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = nowMs();
    const percent = total > 0 ? Math.min(100, Math.round((loadedCipherBytes / total) * 100)) : null;
    if (force) {
      lastEmitAt = now;
      lastEmittedPercent = percent;
      onProgress({
        loaded: loadedCipherBytes,
        total: total || loadedCipherBytes,
        percent: (total || loadedCipherBytes) > 0 ? 100 : null,
      });
      return;
    }
    if (now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    if (percent === null || lastEmittedPercent === null || percent !== lastEmittedPercent) {
      lastEmitAt = now;
      lastEmittedPercent = percent;
      onProgress({
        loaded: loadedCipherBytes,
        total,
        percent,
      });
    }
  };

  onProgress?.({
    loaded: loadedCipherBytes,
    total,
    percent: lastEmittedPercent,
  });

  let leftoverSent = leftover.byteLength === 0;
  let readerClosed = false;

  const ciphertextDataStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!leftoverSent) {
        leftoverSent = true;
        loadedCipherBytes += leftover.byteLength;
        emitProgress(false);
        controller.enqueue(leftover);
        leftover = new Uint8Array(0);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        readerClosed = true;
        emitProgress(true);
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        loadedCipherBytes += value.byteLength;
        emitProgress(false);
        controller.enqueue(value);
      }
    },
    async cancel() {
      if (!readerClosed) {
        readerClosed = true;
        await reader.cancel().catch(() => {});
      }
    },
  });

  const decryptTransform = createAbenc2DecryptTransformStream(session);
  const plaintextStream = ciphertextDataStream.pipeThrough(decryptTransform);
  const expectedPlaintextSize = computeAbenc2ExpectedPlaintextSize(
    total,
    session.prefixBytesLength,
    session.encryptedFrameSize
  );

  return {
    name: session.name,
    mimeType: session.mimeType,
    expectedPlaintextSize,
    plaintextStream,
    cancel: async () => {
      if (!readerClosed) {
        readerClosed = true;
        await reader.cancel().catch(() => {});
      }
    },
  };
}

async function decryptAbenc2Buffer(
  raw: Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName: string,
  preflightKey?: Abenc2PreflightKey | null
): Promise<DecryptedPayload> {
  const session = await parseAndAuthenticateAbenc2Prefix(
    raw,
    passphrase,
    fallbackName,
    preflightKey
  );
  const dataSection = raw.subarray(session.prefixBytesLength);
  if (dataSection.byteLength < GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const plainParts: Uint8Array<ArrayBuffer>[] = [];
  let totalPlainBytes = 0;
  let offset = 0;
  let chunkIndex = 1;

  while (offset < dataSection.byteLength) {
    const remaining = dataSection.byteLength - offset;
    const isFinal = remaining <= session.encryptedFrameSize;
    const frameLen = isFinal ? remaining : session.encryptedFrameSize;
    if (frameLen < GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    const frameBytes = dataSection.subarray(offset, offset + frameLen);
    let plainBuf: ArrayBuffer;
    try {
      plainBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: deriveAbenc2ChunkNonce(session.baseNonce, chunkIndex),
          additionalData: buildAbenc2Aad(session.header, chunkIndex, isFinal),
          tagLength: 128,
        },
        session.key,
        frameBytes
      );
    } catch {
      throw new Error('Incorrect passphrase or tampered encrypted file');
    }
    const plainChunk = new Uint8Array(plainBuf);
    plainParts.push(plainChunk);
    totalPlainBytes += plainChunk.byteLength;
    offset += frameLen;
    chunkIndex++;
  }

  if (plainParts.length === 1) {
    return {
      name: session.name,
      mimeType: session.mimeType,
      bytes: plainParts[0],
    };
  }

  const merged = new Uint8Array(totalPlainBytes);
  let writeOffset = 0;
  for (const part of plainParts) {
    merged.set(part, writeOffset);
    writeOffset += part.byteLength;
  }

  return {
    name: session.name,
    mimeType: session.mimeType,
    bytes: merged,
  };
}

/**
 * Decrypts an ABENC1 or ABENC2 AES-256-GCM payload and returns original filename,
 * MIME type, and plaintext bytes.
 */
export async function decryptBufferAesGcm(
  encryptedInput: ArrayBuffer | Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName = 'decrypted-file',
  preflightKey?: Abenc2PreflightKey | null
): Promise<DecryptedPayload> {
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }

  const raw = encryptedInput instanceof Uint8Array ? encryptedInput : new Uint8Array(encryptedInput);
  if (raw.byteLength < ABENC1_MAGIC.length) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const format = detectAbencFormat(raw);
  if (format === 'ABENC2') {
    return decryptAbenc2Buffer(raw, passphrase, fallbackName, preflightKey);
  }
  if (format === 'ABENC1') {
    return decryptAbenc1Buffer(raw, passphrase, fallbackName);
  }
  throw new Error('Unsupported encrypted file format');
}
