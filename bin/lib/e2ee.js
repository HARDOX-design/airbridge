'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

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

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  throw new Error(
    'Encrypted input must be a Buffer, TypedArray, or ArrayBuffer',
  );
}

/**
 * Decrypts an ABENC1 or ABENC2 AES-256-GCM buffer and returns original filename, MIME type, and bytes.
 * Compatible with frontend/src/utils/e2ee.ts decryptBufferAesGcm().
 */
async function decryptBufferAesGcm(
  encryptedInput,
  passphrase,
  fallbackName = 'decrypted-file',
) {
  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }

  const raw = toBuffer(encryptedInput);
  if (raw.length < ABENC_MAGIC.length) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const format = detectAbencFormat(raw);
  if (!format) {
    throw new Error('Unsupported encrypted file format');
  }

  if (format === 'ABENC2') {
    if (raw.length < ABENC2_HEADER_BYTES + 4) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    const header = raw.subarray(0, ABENC2_HEADER_BYTES);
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
    const metaCipherLen = raw.readUInt32BE(ABENC2_HEADER_BYTES);
    if (
      metaCipherLen < GCM_TAG_BYTES ||
      metaCipherLen > MAX_METADATA_BYTES + GCM_TAG_BYTES
    ) {
      throw new Error('Corrupted encrypted metadata length');
    }
    const prefixBytesLength = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
    if (raw.length < prefixBytesLength + GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    const key = await deriveAesGcmKey(passphrase, salt);
    const metaPlain = decryptAbenc2Frame(
      key,
      baseNonce,
      header,
      0,
      false,
      raw.subarray(ABENC2_HEADER_BYTES + 4, prefixBytesLength),
    );
    const { name, mimeType } = parseMetadataJson(metaPlain, fallbackName);

    const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
    const plainChunks = [];
    let offset = prefixBytesLength;
    let chunkIndex = 1;
    while (offset < raw.length) {
      const frameEnd = Math.min(raw.length, offset + encryptedFrameSize);
      const isFinal = frameEnd === raw.length;
      const plainFrame = decryptAbenc2Frame(
        key,
        baseNonce,
        header,
        chunkIndex,
        isFinal,
        raw.subarray(offset, frameEnd),
      );
      if (plainFrame.length > 0) {
        plainChunks.push(plainFrame);
      }
      offset = frameEnd;
      chunkIndex += 1;
    }

    return {
      name,
      mimeType,
      bytes:
        plainChunks.length === 1 ? plainChunks[0] : Buffer.concat(plainChunks),
    };
  }

  if (raw.length < HEADER_BYTES + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const header = raw.subarray(0, HEADER_BYTES);
  const salt = raw.subarray(
    ABENC_MAGIC.length,
    ABENC_MAGIC.length + SALT_BYTES,
  );
  const iv = raw.subarray(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
  const ciphertext = raw.subarray(HEADER_BYTES, raw.length - GCM_TAG_BYTES);
  const authTag = raw.subarray(raw.length - GCM_TAG_BYTES);

  let plainBytes;
  try {
    const key = await deriveAesGcmKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(authTag);
    const first = decipher.update(ciphertext);
    const final = decipher.final();
    plainBytes = final.length > 0 ? Buffer.concat([first, final]) : first;
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }

  if (plainBytes.length < 4) {
    throw new Error('Corrupted encrypted metadata');
  }

  const metaLen = plainBytes.readUInt32BE(0);
  if (metaLen > plainBytes.length - 4 || metaLen > MAX_METADATA_BYTES) {
    throw new Error('Corrupted encrypted metadata length');
  }

  const { name, mimeType } = parseMetadataJson(
    plainBytes.subarray(4, 4 + metaLen),
    fallbackName,
  );

  return {
    name,
    mimeType,
    bytes: plainBytes.subarray(4 + metaLen),
  };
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

async function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // Ignore ENOENT and cleanup failures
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
        const abortErr = new Error('Decryption cancelled.');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORT_ERR';
        throw abortErr;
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
          const abortErr = new Error('Decryption cancelled.');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          throw abortErr;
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
      const abortErr = new Error('Decryption cancelled.');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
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
        const abortErr = new Error('Decryption cancelled.');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORT_ERR';
        throw abortErr;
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
      const err = new Error('Input cancelled.');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      finish(err);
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
          const err = new Error('Input cancelled.');
          err.name = 'AbortError';
          err.code = 'ABORT_ERR';
          finish(err);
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
    promptLabel = 'Enter decryption passphrase: ',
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
    entered = await promptPassphrase({ prompt: promptLabel, signal });
  } else {
    entered = await promptHiddenInput({
      prompt: promptLabel,
      stdin,
      stderr,
      signal,
      nonInteractiveError:
        'Passphrase required to decrypt .abenc file in non-interactive mode. Provide --passphrase-env, --passphrase-file, or --passphrase (or --keep-encrypted to save raw ciphertext).',
    });
  }

  if (typeof entered !== 'string' || entered.length === 0) {
    throw new Error('Passphrase is required to decrypt');
  }
  return entered;
}

module.exports = {
  ABENC_MAGIC,
  ABENC2_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  HEADER_BYTES,
  ABENC2_HEADER_BYTES,
  GCM_TAG_BYTES,
  PBKDF2_ITERATIONS,
  MAX_METADATA_BYTES,
  detectAbencFormat,
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
  decryptBufferAesGcm,
  decryptFileAesGcm,
  promptHiddenInput,
  resolvePassphrase,
};
