'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { createAbortError, unlinkQuietly } = require('./transferHelpers');

const pbkdf2Async = promisify(crypto.pbkdf2);

const ABENC_MAGIC = Buffer.from([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]); // "ABENC1"
const ABENC2_MAGIC = Buffer.from([0x41, 0x42, 0x45, 0x4e, 0x43, 0x32]); // "ABENC2"
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HEADER_BYTES = ABENC_MAGIC.length + SALT_BYTES + IV_BYTES; // 34 bytes
const ABENC2_HEADER_BYTES = ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES + 4; // 38 bytes
const GCM_TAG_BYTES = 16;
const PBKDF2_ITERATIONS = 310000;
const AES_KEY_BYTES = 32;
const MAX_METADATA_BYTES = 64 * 1024;
const ABENC2_DEFAULT_CHUNK_SIZE = 1024 * 1024; // 1 MiB plaintext per AEAD frame
const ABENC2_MIN_CHUNK_SIZE = 1024;
const ABENC2_MAX_CHUNK_SIZE = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

function isEncryptedPayloadFilename(filename) {
  return String(filename || '')
    .trim()
    .toLowerCase()
    .endsWith('.abenc');
}

function stripEncryptedExtension(filename) {
  const trimmed = String(filename || '').trim();
  if (trimmed.toLowerCase().endsWith('.abenc') && trimmed.length > 6) {
    return trimmed.slice(0, -6);
  }
  return trimmed;
}

function appendEncryptedExtension(filename) {
  const trimmed = String(filename || '').trim() || 'file';
  return isEncryptedPayloadFilename(trimmed) ? trimmed : `${trimmed}.abenc`;
}

function encodeFileMetadata(filename, mimeType = 'application/octet-stream') {
  return Buffer.from(
    JSON.stringify({
      name: String(filename || '').trim() || 'file',
      mimeType: String(mimeType || '').trim() || 'application/octet-stream',
    }),
    'utf8',
  );
}

function deriveAesGcmKey(passphrase, salt) {
  return pbkdf2Async(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    AES_KEY_BYTES,
    'sha256',
  );
}

function detectAbencFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < ABENC_MAGIC.length) {
    return null;
  }
  const magic = buf.subarray(0, ABENC_MAGIC.length);
  if (magic.equals(ABENC2_MAGIC)) return 'ABENC2';
  if (magic.equals(ABENC_MAGIC)) return 'ABENC1';
  return null;
}

function validateAbenc2ChunkSize(chunkSize) {
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < ABENC2_MIN_CHUNK_SIZE ||
    chunkSize > ABENC2_MAX_CHUNK_SIZE
  ) {
    throw new Error('Invalid ABENC2 chunk size');
  }
  return chunkSize;
}

function deriveAbenc2ChunkNonce(baseNonce, chunkIndex) {
  const nonce = Buffer.from(baseNonce);
  let idx = BigInt(chunkIndex);
  for (let i = IV_BYTES - 1; i >= 4; i -= 1) {
    nonce[i] ^= Number(idx & 0xffn);
    idx >>= 8n;
  }
  return nonce;
}

function buildAbenc2Aad(header, chunkIndex, isFinal) {
  const aad = Buffer.allocUnsafe(ABENC2_HEADER_BYTES + 8 + 1);
  header.copy(aad, 0, 0, ABENC2_HEADER_BYTES);
  aad.writeBigUInt64BE(BigInt(chunkIndex), ABENC2_HEADER_BYTES);
  aad[ABENC2_HEADER_BYTES + 8] = isFinal ? 1 : 0;
  return aad;
}

function encryptAbenc2Frame(
  key,
  baseNonce,
  header,
  chunkIndex,
  isFinal,
  plainBuf,
) {
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    key,
    deriveAbenc2ChunkNonce(baseNonce, chunkIndex),
  );
  cipher.setAAD(buildAbenc2Aad(header, chunkIndex, isFinal));
  const encrypted = cipher.update(plainBuf);
  const final = cipher.final();
  const authTag = cipher.getAuthTag();
  return final.length > 0
    ? Buffer.concat([encrypted, final, authTag])
    : Buffer.concat([encrypted, authTag]);
}

/**
 * Initializes a lightweight ABENC2 encryption session (fresh salt + base nonce,
 * derived 256-bit key, and authenticated metadata Frame 0) without reading file contents.
 * Matches frontend/src/utils/e2ee.ts createAbenc2EncryptionSession() byte-for-byte.
 */
async function createAbenc2EncryptionSession(options) {
  const {
    name = 'file',
    mimeType = 'application/octet-stream',
    plainFileSize = 0,
    passphrase,
    plaintextChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
  } = options || {};

  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Passphrase is required to encrypt');
  }

  const chunkSize = validateAbenc2ChunkSize(plaintextChunkSize);
  const normalizedPlainSize = Math.max(0, Number(plainFileSize) || 0);
  const salt = crypto.randomBytes(SALT_BYTES);
  const baseNonce = crypto.randomBytes(IV_BYTES);

  const header = Buffer.allocUnsafe(ABENC2_HEADER_BYTES);
  ABENC2_MAGIC.copy(header, 0);
  salt.copy(header, ABENC2_MAGIC.length);
  baseNonce.copy(header, ABENC2_MAGIC.length + SALT_BYTES);
  header.writeUInt32BE(chunkSize, ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES);

  const key = await deriveAesGcmKey(passphrase, salt);
  const metaBytes = encodeFileMetadata(name, mimeType);
  if (metaBytes.length > MAX_METADATA_BYTES) {
    throw new Error('Encrypted metadata exceeds maximum allowed size');
  }
  const metaCipherBytes = encryptAbenc2Frame(
    key,
    baseNonce,
    header,
    0,
    false,
    metaBytes,
  );

  const prefixBytes = Buffer.allocUnsafe(
    ABENC2_HEADER_BYTES + 4 + metaCipherBytes.length,
  );
  header.copy(prefixBytes, 0);
  prefixBytes.writeUInt32BE(metaCipherBytes.length, ABENC2_HEADER_BYTES);
  metaCipherBytes.copy(prefixBytes, ABENC2_HEADER_BYTES + 4);

  const numDataChunks = Math.max(1, Math.ceil(normalizedPlainSize / chunkSize));
  const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
  const totalEncryptedSize =
    prefixBytes.length + normalizedPlainSize + numDataChunks * GCM_TAG_BYTES;
  const encryptedName = appendEncryptedExtension(name);

  return {
    header,
    prefixBytes,
    baseNonce,
    plaintextChunkSize: chunkSize,
    encryptedFrameSize,
    plainFileSize: normalizedPlainSize,
    totalEncryptedSize,
    numDataChunks,
    encryptedName,
    key,
  };
}

/**
 * Encrypts the exact ABENC2 ciphertext bytes corresponding to virtual byte range [start, end)
 * of the encrypted output, reading only overlapping plaintext chunks from fileHandle.
 * Matches frontend/src/utils/e2ee.ts encryptAbenc2Range() byte-for-byte.
 */
async function encryptAbenc2FileRange(fileHandle, session, start, end) {
  const clampedStart = Math.max(0, Math.min(session.totalEncryptedSize, start));
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(session.totalEncryptedSize, end),
  );
  if (clampedEnd <= clampedStart) {
    return Buffer.alloc(0);
  }

  const parts = [];
  const prefixLen = session.prefixBytes.length;
  if (clampedStart < prefixLen) {
    const prefixEnd = Math.min(clampedEnd, prefixLen);
    parts.push(session.prefixBytes.subarray(clampedStart, prefixEnd));
  }

  if (clampedEnd > prefixLen) {
    const dataStart = Math.max(clampedStart, prefixLen) - prefixLen;
    const dataEnd = clampedEnd - prefixLen;
    const firstFrame = Math.floor(dataStart / session.encryptedFrameSize);
    const lastFrame = Math.min(
      session.numDataChunks - 1,
      Math.floor((dataEnd - 1) / session.encryptedFrameSize),
    );

    for (let frameIdx = firstFrame; frameIdx <= lastFrame; frameIdx += 1) {
      const plainStart = frameIdx * session.plaintextChunkSize;
      const plainEnd = Math.min(
        session.plainFileSize,
        plainStart + session.plaintextChunkSize,
      );
      const plainLen = Math.max(0, plainEnd - plainStart);
      const plainBuf =
        plainLen > 0
          ? await readExact(fileHandle, plainLen, plainStart)
          : Buffer.alloc(0);
      const isFinal = frameIdx === session.numDataChunks - 1;
      const cipherBytes = encryptAbenc2Frame(
        session.key,
        session.baseNonce,
        session.header,
        frameIdx + 1,
        isFinal,
        plainBuf,
      );
      const frameGlobalStart = frameIdx * session.encryptedFrameSize;
      const sliceStart = Math.max(0, dataStart - frameGlobalStart);
      const sliceEnd = Math.min(cipherBytes.length, dataEnd - frameGlobalStart);
      parts.push(
        sliceStart === 0 && sliceEnd === cipherBytes.length
          ? cipherBytes
          : cipherBytes.subarray(sliceStart, sliceEnd),
      );
    }
  }

  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  throw new Error('Input must be a Buffer, TypedArray, or ArrayBuffer');
}

/**
 * Encrypts an in-memory buffer using ABENC2 chunked PBKDF2-SHA256 + AES-256-GCM.
 */
async function encryptBufferAesGcm(plainInput, passphrase, options = {}) {
  const {
    name = 'file',
    mimeType = 'application/octet-stream',
    plaintextChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
  } = options;
  const raw = toBuffer(plainInput);
  const session = await createAbenc2EncryptionSession({
    name,
    mimeType,
    plainFileSize: raw.length,
    passphrase,
    plaintextChunkSize,
  });

  const parts = [session.prefixBytes];
  for (let frameIdx = 0; frameIdx < session.numDataChunks; frameIdx += 1) {
    const plainStart = frameIdx * session.plaintextChunkSize;
    const plainEnd = Math.min(
      raw.length,
      plainStart + session.plaintextChunkSize,
    );
    const plainSlice =
      plainEnd > plainStart
        ? raw.subarray(plainStart, plainEnd)
        : Buffer.alloc(0);
    const isFinal = frameIdx === session.numDataChunks - 1;
    parts.push(
      encryptAbenc2Frame(
        session.key,
        session.baseNonce,
        session.header,
        frameIdx + 1,
        isFinal,
        plainSlice,
      ),
    );
  }

  return {
    encryptedName: session.encryptedName,
    bytes: Buffer.concat(parts),
  };
}

/**
 * Creates a streaming ABENC2 encryptor for unknown-length inputs (such as piped stdin).
 * Buffers at most one active plaintext chunk so memory stays bounded while ensuring
 * the final frame is authenticated with isFinal=true (including 0-byte inputs).
 */
async function createAbenc2StreamEncryptor(options) {
  const session = await createAbenc2EncryptionSession({
    ...options,
    plainFileSize: 0,
  });

  const chunkSize = session.plaintextChunkSize;
  let pendingChunks = [];
  let pendingLen = 0;
  let nextChunkIndex = 1;
  let finished = false;

  const takePending = (count) => {
    if (count <= 0) return Buffer.alloc(0);
    if (pendingChunks.length === 1 && pendingChunks[0].length === count) {
      const only = pendingChunks[0];
      pendingChunks = [];
      pendingLen = 0;
      return only;
    }
    const merged =
      pendingChunks.length === 1
        ? pendingChunks[0]
        : Buffer.concat(pendingChunks, pendingLen);
    if (count >= merged.length) {
      pendingChunks = [];
      pendingLen = 0;
      return merged;
    }
    const head = merged.subarray(0, count);
    const tail = merged.subarray(count);
    pendingChunks = [tail];
    pendingLen = tail.length;
    return head;
  };

  return {
    encryptedName: session.encryptedName,
    prefixBytes: session.prefixBytes,
    plaintextChunkSize: chunkSize,
    pushPlaintext(rawChunk) {
      if (finished) {
        throw new Error(
          'Cannot push plaintext after stream encryptor finished',
        );
      }
      const buf = toBuffer(rawChunk);
      if (buf.length === 0) return [];
      pendingChunks.push(buf);
      pendingLen += buf.length;

      const outFrames = [];
      // Keep at least 1 byte buffered until finish() so we know whether the frame is final.
      while (pendingLen > chunkSize) {
        const plainFrame = takePending(chunkSize);
        outFrames.push(
          encryptAbenc2Frame(
            session.key,
            session.baseNonce,
            session.header,
            nextChunkIndex,
            false,
            plainFrame,
          ),
        );
        nextChunkIndex += 1;
      }
      return outFrames;
    },
    finish() {
      if (finished) {
        throw new Error('Stream encryptor already finished');
      }
      finished = true;
      const finalPlain = takePending(pendingLen);
      return encryptAbenc2Frame(
        session.key,
        session.baseNonce,
        session.header,
        nextChunkIndex,
        true,
        finalPlain,
      );
    },
  };
}

function decryptAbenc2Frame(
  key,
  baseNonce,
  header,
  chunkIndex,
  isFinal,
  frameBuf,
) {
  if (frameBuf.length < GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }
  const ciphertext = frameBuf.subarray(0, frameBuf.length - GCM_TAG_BYTES);
  const authTag = frameBuf.subarray(frameBuf.length - GCM_TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      deriveAbenc2ChunkNonce(baseNonce, chunkIndex),
    );
    decipher.setAAD(buildAbenc2Aad(header, chunkIndex, isFinal));
    decipher.setAuthTag(authTag);
    const first = decipher.update(ciphertext);
    const final = decipher.final();
    return final.length > 0 ? Buffer.concat([first, final]) : first;
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }
}

async function readExact(handle, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buf,
      filled,
      length - filled,
      position + filled,
    );
    if (bytesRead <= 0) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    filled += bytesRead;
  }
  return buf;
}

function parseMetadataJson(metaBuf, fallbackName) {
  let parsedName =
    String(fallbackName || '')
      .replace(/\.abenc$/i, '')
      .trim() || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  try {
    const meta = JSON.parse(metaBuf.toString('utf8'));
    if (typeof meta?.name === 'string' && meta.name.trim()) {
      parsedName = meta.name.trim();
    }
    if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
      parsedMime = meta.mimeType.trim();
    }
  } catch {
    // Keep sanitized fallback metadata if JSON parse fails (matches frontend/src/utils/e2ee.ts)
  }
  return { name: parsedName, mimeType: parsedMime };
}

async function writeAll(handle, chunk) {
  if (!chunk || chunk.length === 0) return;
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error('Failed to write decrypted bytes to disk');
    }
    offset += bytesWritten;
  }
}

/**
 * Streams decryption of an ABENC1 file on disk into tempOutputPath.
 * Guarantees tempOutputPath is deleted if GCM authentication or framing fails.
 */
async function decryptFileAesGcm(options) {
  const {
    inputPath,
    tempOutputPath,
    passphrase,
    fallbackName = 'decrypted-file',
    signal = null,
  } = options || {};

  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!inputPath || !tempOutputPath) {
    throw new Error('inputPath and tempOutputPath are required to decrypt');
  }

  let inputHandle = null;
  let outputHandle = null;
  let succeeded = false;

  try {
    inputHandle = await fs.promises.open(inputPath, 'r', 0o600);
    const st = await inputHandle.stat();
    if (!st.isFile() || st.size < ABENC_MAGIC.length) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    const magicBuf = await readExact(inputHandle, ABENC_MAGIC.length, 0);
    const format = detectAbencFormat(magicBuf);
    if (!format) {
      throw new Error('Unsupported encrypted file format');
    }

    if (format === 'ABENC2') {
      if (st.size < ABENC2_HEADER_BYTES + 4) {
        throw new Error('Invalid or truncated encrypted payload');
      }
      const headerAndMetaLen = await readExact(
        inputHandle,
        ABENC2_HEADER_BYTES + 4,
        0,
      );
      const header = headerAndMetaLen.subarray(0, ABENC2_HEADER_BYTES);
      const salt = header.subarray(
        ABENC2_MAGIC.length,
        ABENC2_MAGIC.length + SALT_BYTES,
      );
      const baseNonce = header.subarray(
        ABENC2_MAGIC.length + SALT_BYTES,
        ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
      );
      const chunkSize = validateAbenc2ChunkSize(
        header.readUInt32BE(ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES),
      );
      const metaCipherLen = headerAndMetaLen.readUInt32BE(ABENC2_HEADER_BYTES);
      if (
        metaCipherLen < GCM_TAG_BYTES ||
        metaCipherLen > MAX_METADATA_BYTES + GCM_TAG_BYTES
      ) {
        throw new Error('Corrupted encrypted metadata length');
      }
      const prefixBytesLength = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
      if (st.size < prefixBytesLength + GCM_TAG_BYTES) {
        throw new Error('Invalid or truncated encrypted payload');
      }

      const metaCipherBytes = await readExact(
        inputHandle,
        metaCipherLen,
        ABENC2_HEADER_BYTES + 4,
      );
      const key = await deriveAesGcmKey(passphrase, salt);

      if (signal && signal.aborted) {
        throw createAbortError('Decryption cancelled.');
      }

      const metaPlain = decryptAbenc2Frame(
        key,
        baseNonce,
        header,
        0,
        false,
        metaCipherBytes,
      );
      const { name, mimeType } = parseMetadataJson(metaPlain, fallbackName);

      outputHandle = await fs.promises.open(tempOutputPath, 'wx', 0o600);

      const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
      let offset = prefixBytesLength;
      let chunkIndex = 1;
      let bytesWritten = 0;

      while (offset < st.size) {
        if (signal && signal.aborted) {
          throw createAbortError('Decryption cancelled.');
        }
        const frameLen = Math.min(encryptedFrameSize, st.size - offset);
        const frameBuf = await readExact(inputHandle, frameLen, offset);
        const isFinal = offset + frameLen === st.size;
        const plainFrame = decryptAbenc2Frame(
          key,
          baseNonce,
          header,
          chunkIndex,
          isFinal,
          frameBuf,
        );
        if (plainFrame.length > 0) {
          await writeAll(outputHandle, plainFrame);
          bytesWritten += plainFrame.length;
        }
        offset += frameLen;
        chunkIndex += 1;
      }

      await outputHandle.close();
      outputHandle = null;
      succeeded = true;

      return {
        name,
        mimeType,
        bytesWritten,
        outputPath: tempOutputPath,
      };
    }

    if (st.size < HEADER_BYTES + GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    const header = await readExact(inputHandle, HEADER_BYTES, 0);
    const authTag = await readExact(
      inputHandle,
      GCM_TAG_BYTES,
      st.size - GCM_TAG_BYTES,
    );

    const salt = header.subarray(
      ABENC_MAGIC.length,
      ABENC_MAGIC.length + SALT_BYTES,
    );
    const iv = header.subarray(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
    const key = await deriveAesGcmKey(passphrase, salt);

    if (signal && signal.aborted) {
      throw createAbortError('Decryption cancelled.');
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(authTag);

    outputHandle = await fs.promises.open(tempOutputPath, 'wx', 0o600);

    let headerParsed = false;
    let metaLen = null;
    let prefixChunks = [];
    let prefixBuffered = 0;
    let metadataBuffer = null;
    let bytesWritten = 0;

    const processPlaintextChunk = async (plainChunk) => {
      if (!plainChunk || plainChunk.length === 0) return;

      if (headerParsed) {
        await writeAll(outputHandle, plainChunk);
        bytesWritten += plainChunk.length;
        return;
      }

      prefixChunks.push(plainChunk);
      prefixBuffered += plainChunk.length;

      if (metaLen === null && prefixBuffered >= 4) {
        const merged =
          prefixChunks.length === 1
            ? prefixChunks[0]
            : Buffer.concat(prefixChunks, prefixBuffered);
        prefixChunks = [merged];
        metaLen = merged.readUInt32BE(0);
        if (metaLen > MAX_METADATA_BYTES) {
          // Wait until GCM authentication runs or fail after final?
          // Do not trust unauthenticated framing; mark invalid and let GCM check run on final().
          metaLen = -1;
        }
      }

      if (metaLen !== null && metaLen >= 0 && prefixBuffered >= 4 + metaLen) {
        const merged =
          prefixChunks.length === 1
            ? prefixChunks[0]
            : Buffer.concat(prefixChunks, prefixBuffered);
        metadataBuffer = merged.subarray(4, 4 + metaLen);
        const remainder = merged.subarray(4 + metaLen);
        prefixChunks = [];
        prefixBuffered = 0;
        headerParsed = true;
        if (remainder.length > 0) {
          await writeAll(outputHandle, remainder);
          bytesWritten += remainder.length;
        }
      }
    };

    const ciphertextEnd = st.size - GCM_TAG_BYTES;
    let offset = HEADER_BYTES;
    const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

    while (offset < ciphertextEnd) {
      if (signal && signal.aborted) {
        throw createAbortError('Decryption cancelled.');
      }
      const toRead = Math.min(STREAM_CHUNK_BYTES, ciphertextEnd - offset);
      const { bytesRead } = await inputHandle.read(readBuf, 0, toRead, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
      const plainChunk = decipher.update(readBuf.subarray(0, bytesRead));
      if (plainChunk.length > 0) {
        await processPlaintextChunk(plainChunk);
      }
    }

    let finalChunk;
    try {
      finalChunk = decipher.final();
    } catch {
      throw new Error('Incorrect passphrase or tampered encrypted file');
    }

    if (finalChunk && finalChunk.length > 0) {
      await processPlaintextChunk(finalChunk);
    }

    if (!headerParsed) {
      if (metaLen === -1) {
        throw new Error('Corrupted encrypted metadata length');
      }
      if (prefixBuffered < 4) {
        throw new Error('Corrupted encrypted metadata');
      }
      throw new Error('Corrupted encrypted metadata length');
    }

    await outputHandle.close();
    outputHandle = null;

    const { name, mimeType } = parseMetadataJson(metadataBuffer, fallbackName);
    succeeded = true;

    return {
      name,
      mimeType,
      bytesWritten,
      outputPath: tempOutputPath,
    };
  } finally {
    if (inputHandle) {
      try {
        await inputHandle.close();
      } catch {
        // Ignore close failures
      }
    }
    if (outputHandle) {
      try {
        await outputHandle.close();
      } catch {
        // Ignore close failures
      }
    }
    if (!succeeded) {
      await unlinkQuietly(tempOutputPath);
    }
  }
}

/**
 * Prompts for a secret (passphrase or PIN) on a TTY without echoing characters.
 */
function promptHiddenInput(options = {}) {
  const {
    prompt = 'Enter passphrase: ',
    stdin = process.stdin,
    stderr = process.stderr,
    signal = null,
    nonInteractiveError = 'Cannot prompt for secret in non-interactive mode.',
  } = options;

  if (!stdin || !stdin.isTTY) {
    return Promise.reject(new Error(nonInteractiveError));
  }

  return new Promise((resolve, reject) => {
    let value = '';
    const hadRawMode = Boolean(stdin.isRaw);
    const canSetRawMode = typeof stdin.setRawMode === 'function';
    let settled = false;

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (canSetRawMode) {
        try {
          stdin.setRawMode(hadRawMode);
        } catch {
          // Ignore raw mode restore errors
        }
      }
      if (typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stderr && typeof stderr.write === 'function') {
        stderr.write('\n');
      }
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };

    const onAbort = () => {
      finish(createAbortError('Input cancelled.'));
    };

    const onEnd = () => {
      finish(null, value);
    };

    const onError = (err) => {
      finish(err);
    };

    const onData = (chunk) => {
      const str = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : String(chunk);
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          finish(null, value);
          return;
        }
        if (ch === '\u0003') {
          finish(createAbortError('Input cancelled.'));
          return;
        }
        if (ch === '\u0004') {
          finish(null, value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ' || ch === '\t') {
          value += ch;
        }
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (stderr && typeof stderr.write === 'function') {
      stderr.write(prompt);
    }

    if (canSetRawMode) {
      try {
        stdin.setRawMode(true);
      } catch {
        // Ignore raw mode errors
      }
    }
    if (typeof stdin.resume === 'function') {
      stdin.resume();
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
  });
}

async function resolvePassphrase(options = {}) {
  const {
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    promptPassphrase = null,
    stdin = process.stdin,
    stderr = process.stderr,
    signal = null,
    allowInteractive = true,
    promptLabel = 'Enter decryption passphrase: ',
    nonInteractiveError = 'Passphrase required to decrypt .abenc file in non-interactive mode. Provide --passphrase-env, --passphrase-file, or --passphrase (or --keep-encrypted to save raw ciphertext).',
    emptyPassphraseError = 'Passphrase is required to decrypt',
  } = options;

  if (typeof passphrase === 'string' && passphrase.length > 0) {
    return passphrase;
  }

  if (typeof passphraseEnv === 'string' && passphraseEnv.length > 0) {
    const val = env && env[passphraseEnv];
    if (typeof val !== 'string' || val.length === 0) {
      throw new Error(
        `Environment variable "${passphraseEnv}" specified by --passphrase-env is not set or empty.`,
      );
    }
    return val;
  }

  if (typeof passphraseFile === 'string' && passphraseFile.length > 0) {
    const resolvedFile = path.resolve(cwd, passphraseFile);
    let raw;
    try {
      raw = await fs.promises.readFile(resolvedFile, 'utf8');
    } catch (err) {
      throw new Error(
        `Failed to read passphrase file "${passphraseFile}": ${err.message}`,
      );
    }
    const stripped = raw.replace(/\r?\n$/, '');
    if (stripped.length === 0) {
      throw new Error(`Passphrase file "${passphraseFile}" is empty.`);
    }
    return stripped;
  }

  let entered;
  if (typeof promptPassphrase === 'function') {
    entered = await promptPassphrase({
      prompt: promptLabel,
      signal,
      nonInteractiveError,
    });
  } else {
    if (!allowInteractive) {
      throw new Error(nonInteractiveError);
    }
    entered = await promptHiddenInput({
      prompt: promptLabel,
      stdin,
      stderr,
      signal,
      nonInteractiveError,
    });
  }

  if (typeof entered !== 'string' || entered.length === 0) {
    throw new Error(emptyPassphraseError);
  }
  return entered;
}

function createCachedPassphraseResolver(optionsOrGetter = {}) {
  let cachedPassphrasePromise = null;
  return () => {
    if (!cachedPassphrasePromise) {
      const nextPromise =
        typeof optionsOrGetter === 'function'
          ? Promise.resolve().then(() => optionsOrGetter())
          : resolvePassphrase(optionsOrGetter || {});
      cachedPassphrasePromise = nextPromise.catch((err) => {
        cachedPassphrasePromise = null;
        throw err;
      });
    }
    return cachedPassphrasePromise;
  };
}

module.exports = {
  ABENC_MAGIC,
  ABENC2_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  HEADER_BYTES,
  ABENC2_HEADER_BYTES,
  ABENC2_DEFAULT_CHUNK_SIZE,
  ABENC2_MIN_CHUNK_SIZE,
  ABENC2_MAX_CHUNK_SIZE,
  GCM_TAG_BYTES,
  PBKDF2_ITERATIONS,
  MAX_METADATA_BYTES,
  detectAbencFormat,
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
  appendEncryptedExtension,
  encryptAbenc2Frame,
  createAbenc2EncryptionSession,
  encryptAbenc2FileRange,
  encryptBufferAesGcm,
  createAbenc2StreamEncryptor,
  decryptFileAesGcm,
  promptHiddenInput,
  resolvePassphrase,
  createCachedPassphraseResolver,
};
