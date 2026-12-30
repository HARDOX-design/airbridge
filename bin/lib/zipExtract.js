'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const ZIP64_EXTRA_ID = 0x0001;
const UINT32_MAX = 0xffffffff;
const DATA_DESCRIPTOR_SIG_BUF = Buffer.from([0x50, 0x4b, 0x07, 0x08]);

const HAS_NATIVE_CRC32 = typeof zlib.crc32 === 'function';
let fallbackCrcTable = null;

function computeCrc32(buf, prevCrc = 0) {
  if (!buf || buf.length === 0) {
    return prevCrc >>> 0;
  }
  if (HAS_NATIVE_CRC32) {
    return zlib.crc32(buf, prevCrc >>> 0) >>> 0;
  }
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let j = 0; j < 8; j += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      fallbackCrcTable[i] = c >>> 0;
    }
  }
  let crc = (prevCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = fallbackCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

class AsyncByteReader {
  constructor(iterable, onBytes = null) {
    this.iterator = iterable[Symbol.asyncIterator]();
    this.onBytes = typeof onBytes === 'function' ? onBytes : null;
    this.chunks = [];
    this.buffered = 0;
    this.eof = false;
  }

  async _pull() {
    if (this.eof) return false;
    const { value, done } = await this.iterator.next();
    if (done) {
      this.eof = true;
      return false;
    }
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (buf.length > 0) {
      this.chunks.push(buf);
      this.buffered += buf.length;
      if (this.onBytes) {
        this.onBytes(buf.length);
      }
    }
    return true;
  }

  unshift(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.unshift(buf);
    this.buffered += buf.length;
  }

  async ensure(n) {
    while (this.buffered < n && !this.eof) {
      await this._pull();
    }
    return this.buffered >= n;
  }

  _consume(n) {
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1 && this.chunks[0].length === n) {
      const out = this.chunks.pop();
      this.buffered = 0;
      return out;
    }
    if (this.chunks[0].length >= n) {
      const first = this.chunks[0];
      const out = first.subarray(0, n);
      if (first.length === n) {
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(n);
      }
      this.buffered -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this.chunks[0];
      const need = n - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this.chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    this.buffered -= n;
    return out;
  }

  async readExact(n) {
    if (n === 0) return Buffer.alloc(0);
    const ok = await this.ensure(n);
    if (!ok) {
      throw new Error(
        `Unexpected end of ZIP archive (needed ${n} bytes, got ${this.buffered}).`,
      );
    }
    return this._consume(n);
  }

  async peekExact(n) {
    const ok = await this.ensure(n);
    if (!ok) return null;
    if (this.chunks[0].length >= n) {
      return this.chunks[0].subarray(0, n);
    }
    // Flatten enough chunks to peek cleanly
    const merged = Buffer.concat(this.chunks, this.buffered);
    this.chunks = [merged];
    return merged.subarray(0, n);
  }

  async readChunk(maxBytes = Infinity) {
    while (this.buffered === 0 && !this.eof) {
      await this._pull();
    }
    if (this.buffered === 0) {
      return null;
    }
    const head = this.chunks[0];
    if (head.length <= maxBytes) {
      this.chunks.shift();
      this.buffered -= head.length;
      return head;
    }
    const out = head.subarray(0, maxBytes);
    this.chunks[0] = head.subarray(maxBytes);
    this.buffered -= maxBytes;
    return out;
  }

  async skip(n) {
    let remaining = BigInt(n);
    while (remaining > 0n) {
      while (this.buffered === 0 && !this.eof) {
        await this._pull();
      }
      if (this.buffered === 0) {
        throw new Error('Unexpected end of ZIP archive while skipping bytes.');
      }
      const head = this.chunks[0];
      const headLen = BigInt(head.length);
      if (headLen <= remaining) {
        this.chunks.shift();
        this.buffered -= head.length;
        remaining -= headLen;
      } else {
        const take = Number(remaining);
        this.chunks[0] = head.subarray(take);
        this.buffered -= take;
        remaining = 0n;
      }
    }
  }

  async drain() {
    this.chunks = [];
    this.buffered = 0;
    while (!this.eof) {
      const pulled = await this._pull();
      if (!pulled) break;
      this.chunks = [];
      this.buffered = 0;
    }
  }

  async close() {
    this.chunks = [];
    this.buffered = 0;
    this.eof = true;
    if (typeof this.iterator.return === 'function') {
      try {
        await this.iterator.return();
      } catch {
        // Ignore stream cleanup errors
      }
    }
  }
}

function parseZip64ExtraField(extraBuf, rawUncompSize, rawCompSize) {
  let offset = 0;
  let hasZip64 = false;
  let uncompressedSize = BigInt(rawUncompSize);
  let compressedSize = BigInt(rawCompSize);

  while (offset + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(offset);
    const dataSize = extraBuf.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extraBuf.length) {
      break;
    }
    if (headerId === ZIP64_EXTRA_ID) {
      hasZip64 = true;
      let fieldOff = offset;
      const fieldEnd = offset + dataSize;
      if (rawUncompSize === UINT32_MAX && fieldOff + 8 <= fieldEnd) {
        uncompressedSize = extraBuf.readBigUInt64LE(fieldOff);
        fieldOff += 8;
      }
      if (rawCompSize === UINT32_MAX && fieldOff + 8 <= fieldEnd) {
        compressedSize = extraBuf.readBigUInt64LE(fieldOff);
        fieldOff += 8;
      }
      break;
    }
    offset += dataSize;
  }

  return { hasZip64, uncompressedSize, compressedSize };
}

async function writeChunkWithBackpressure(stream, chunk) {
  if (!chunk || chunk.length === 0) return;
  if (stream.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

const DEFAULT_MAX_RENAME_ATTEMPTS = 1000;

function buildRenamedCandidatePath(destPath, attempt) {
  const parsed = path.parse(destPath);
  return path.join(parsed.dir, `${parsed.name} (${attempt})${parsed.ext}`);
}

async function openOutputFileStream(
  destPath,
  overwrite,
  {
    flags = null,
    isAppend = false,
    rename = false,
    maxRenameAttempts = DEFAULT_MAX_RENAME_ATTEMPTS,
  } = {},
) {
  const resolvedFlags = flags || (overwrite ? 'w' : 'wx');
  const maxAttempts =
    Number.isInteger(maxRenameAttempts) && maxRenameAttempts >= 0
      ? maxRenameAttempts
      : DEFAULT_MAX_RENAME_ATTEMPTS;

  let attempt = 0;
  while (true) {
    const candidatePath =
      attempt === 0 ? destPath : buildRenamedCandidatePath(destPath, attempt);
    let createdFile = false;
    const fileStream = fs.createWriteStream(candidatePath, {
      flags: resolvedFlags,
    });

    try {
      await new Promise((resolve, reject) => {
        const onOpen = () => {
          createdFile = !isAppend;
          cleanup();
          resolve();
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          fileStream.off('open', onOpen);
          fileStream.off('error', onError);
        };
        fileStream.once('open', onOpen);
        fileStream.once('error', onError);
      });
      return { fileStream, createdFile, localPath: candidatePath };
    } catch (err) {
      if (!fileStream.destroyed) {
        fileStream.destroy();
      }
      if (err && err.code === 'EEXIST') {
        if (rename && resolvedFlags === 'wx') {
          attempt += 1;
          if (attempt <= maxAttempts) {
            continue;
          }
          const exhaustedErr = new Error(
            `Could not find an available filename for ${destPath} after ${maxAttempts} rename attempts.`,
          );
          exhaustedErr.code = 'EEXIST';
          throw exhaustedErr;
        }
        const existsErr = new Error(
          `Destination file already exists: ${destPath}. Pass --overwrite to replace it or --rename to keep both.`,
        );
        existsErr.code = 'EEXIST';
        throw existsErr;
      }
      throw err;
    }
  }
}

async function closeOutputFileStream(fileStream) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      fileStream.off('error', onError);
      fileStream.off('finish', onFinish);
    };
    fileStream.once('error', onError);
    fileStream.once('finish', onFinish);
    fileStream.end();
  });
}

async function cleanupOutputFileStream(
  fileStream,
  destPath,
  { createdFile = false, overwrite = false, preservePartial = false } = {},
) {
  if (fileStream && !fileStream.destroyed) {
    if (preservePartial && !fileStream.writableEnded && !fileStream.errored) {
      await new Promise((resolve) => {
        const done = () => resolve();
        fileStream.once('finish', done);
        fileStream.once('close', done);
        fileStream.once('error', done);
        try {
          fileStream.end();
        } catch {
          done();
        }
      });
    } else {
      fileStream.on('error', () => {});
      fileStream.destroy();
    }
  }
  if (createdFile && !overwrite && !preservePartial) {
    try {
      await fs.promises.unlink(destPath);
    } catch {
      // Ignore cleanup failures
    }
  }
}

async function readAndVerifyDataDescriptor(
  reader,
  expectedCrc,
  actualCompSize,
  actualUncompSize,
  useZip64,
) {
  const sigPeek = await reader.peekExact(4);
  if (!sigPeek) {
    throw new Error(
      'Unexpected end of ZIP archive while reading data descriptor.',
    );
  }
  const hasSig = sigPeek.readUInt32LE(0) === SIG_DATA_DESCRIPTOR;
  const is64 =
    useZip64 ||
    actualCompSize >= 0xffffffffn ||
    actualUncompSize >= 0xffffffffn;
  const ddLen = (hasSig ? 4 : 0) + 4 + (is64 ? 16 : 8);
  const ddBuf = await reader.readExact(ddLen);
  const off = hasSig ? 4 : 0;

  const ddCrc = ddBuf.readUInt32LE(off);
  const ddCompSize = is64
    ? ddBuf.readBigUInt64LE(off + 4)
    : BigInt(ddBuf.readUInt32LE(off + 4));
  const ddUncompSize = is64
    ? ddBuf.readBigUInt64LE(off + 12)
    : BigInt(ddBuf.readUInt32LE(off + 8));

  if (ddCrc !== expectedCrc >>> 0) {
    throw new Error(
      `ZIP CRC-32 mismatch in data descriptor (expected 0x${ddCrc.toString(16)}, got 0x${(expectedCrc >>> 0).toString(16)}).`,
    );
  }
  if (ddCompSize !== actualCompSize || ddUncompSize !== actualUncompSize) {
    throw new Error(
      `ZIP size mismatch in data descriptor (declared ${ddCompSize}/${ddUncompSize}, actual ${actualCompSize}/${actualUncompSize}).`,
    );
  }
}

async function extractStoredFixedLength(reader, fileStream, expectedSize) {
  let remaining = expectedSize;
  let crc = 0;
  let written = 0n;

  while (remaining > 0n) {
    const maxTake = remaining > 65536n ? 65536 : Number(remaining);
    const chunk = await reader.readChunk(maxTake);
    if (!chunk) {
      throw new Error(
        'Unexpected end of ZIP archive while reading stored entry data.',
      );
    }
    crc = computeCrc32(chunk, crc);
    await writeChunkWithBackpressure(fileStream, chunk);
    const len = BigInt(chunk.length);
    remaining -= len;
    written += len;
  }

  return { compSize: written, uncompSize: written, crc };
}

function isValidNextZipSignature(sig) {
  return (
    sig === SIG_LOCAL_FILE_HEADER ||
    sig === SIG_CENTRAL_DIR_HEADER ||
    sig === SIG_EOCD ||
    sig === SIG_ZIP64_EOCD
  );
}

async function extractStoredUnknownLength(reader, fileStream, preferZip64) {
  // Scan streaming data for Data Descriptor (0x08074b50) with O(1) memory lookahead.
  // Maximum descriptor + next-header signature lookahead is 24 + 4 = 28 bytes.
  const MAX_LOOKAHEAD = 28;
  let buf = Buffer.alloc(0);
  let crc = 0;
  let written = 0n;

  while (true) {
    while (buf.length < MAX_LOOKAHEAD) {
      const next = await reader.readChunk(65536);
      if (!next) break;
      buf = buf.length === 0 ? next : Buffer.concat([buf, next]);
    }

    if (buf.length === 0) {
      throw new Error(
        'Unexpected end of ZIP archive while scanning for stored data descriptor.',
      );
    }

    const sigIdx = buf.indexOf(DATA_DESCRIPTOR_SIG_BUF);
    if (sigIdx === -1) {
      // Keep last 3 bytes in case signature spans chunk boundary
      const safeLen = Math.max(0, buf.length - 3);
      if (safeLen > 0) {
        const safeSlice = buf.subarray(0, safeLen);
        crc = computeCrc32(safeSlice, crc);
        await writeChunkWithBackpressure(fileStream, safeSlice);
        written += BigInt(safeLen);
        buf = buf.subarray(safeLen);
      } else {
        // EOF reached without finding data descriptor
        throw new Error(
          'Unexpected end of ZIP archive: missing data descriptor for stored entry.',
        );
      }
      continue;
    }

    // Flush all bytes before the candidate signature
    if (sigIdx > 0) {
      const prefix = buf.subarray(0, sigIdx);
      crc = computeCrc32(prefix, crc);
      await writeChunkWithBackpressure(fileStream, prefix);
      written += BigInt(sigIdx);
      buf = buf.subarray(sigIdx);
    }

    // Ensure enough bytes to inspect candidate 16-byte or 24-byte descriptor + 4-byte next signature
    while (buf.length < MAX_LOOKAHEAD) {
      const next = await reader.readChunk(65536);
      if (!next) break;
      buf = Buffer.concat([buf, next]);
    }

    const tryLengths =
      preferZip64 || written >= 0xffffffffn ? [24, 16] : [16, 24];
    let matchedLen = 0;

    for (const ddLen of tryLengths) {
      if (buf.length < ddLen) continue;
      const is64 = ddLen === 24;
      const ddCrc = buf.readUInt32LE(4);
      const ddComp = is64
        ? buf.readBigUInt64LE(8)
        : BigInt(buf.readUInt32LE(8));
      const ddUncomp = is64
        ? buf.readBigUInt64LE(16)
        : BigInt(buf.readUInt32LE(12));

      if (ddCrc === crc >>> 0 && ddComp === written && ddUncomp === written) {
        if (buf.length >= ddLen + 4) {
          const nextSig = buf.readUInt32LE(ddLen);
          if (!isValidNextZipSignature(nextSig)) {
            continue;
          }
        }
        matchedLen = ddLen;
        break;
      }
    }

    if (matchedLen > 0) {
      const leftover = buf.subarray(matchedLen);
      if (leftover.length > 0) {
        reader.unshift(leftover);
      }
      return { compSize: written, uncompSize: written, crc };
    }

    // False positive: literal file bytes matched 0x08074b50; emit 4 bytes and continue scanning
    const literal = buf.subarray(0, 4);
    crc = computeCrc32(literal, crc);
    await writeChunkWithBackpressure(fileStream, literal);
    written += 4n;
    buf = buf.subarray(4);
  }
}

async function extractDeflateEntry(reader, fileStream, options) {
  const { hasDataDescriptor, declaredCompSize, declaredUncompSize } = options;

  const hasKnownCompSize = !hasDataDescriptor;
  const maxUncompSize =
    !hasDataDescriptor || declaredUncompSize > 0n ? declaredUncompSize : null;

  const inflater = zlib.createInflateRaw();
  let crc = 0;
  let uncompWritten = 0n;
  let totalFed = 0n;
  let inflateEnded = false;
  let inflateError = null;
  let writeChain = Promise.resolve();

  const onInflateData = (outChunk) => {
    uncompWritten += BigInt(outChunk.length);
    if (maxUncompSize !== null && uncompWritten > maxUncompSize) {
      const sizeErr = new Error(
        `ZIP entry exceeds declared uncompressed size (declared ${maxUncompSize}, received ${uncompWritten}).`,
      );
      inflateError = sizeErr;
      inflater.destroy(sizeErr);
      return;
    }
    crc = computeCrc32(outChunk, crc);
    inflater.pause();
    writeChain = writeChain
      .then(async () => {
        if (inflateError || fileStream.destroyed) return;
        await writeChunkWithBackpressure(fileStream, outChunk);
        if (!inflateError && !inflater.destroyed) {
          inflater.resume();
        }
      })
      .catch((err) => {
        if (!inflateError) {
          inflateError = err;
        }
        if (!inflater.destroyed) {
          inflater.destroy(err);
        }
      });
  };

  let resolveEnd;
  const endPromise = new Promise((resolve) => {
    resolveEnd = resolve;
  });

  inflater.on('data', onInflateData);
  inflater.once('end', () => {
    inflateEnded = true;
    resolveEnd();
  });
  inflater.once('error', (err) => {
    if (!inflateError) {
      inflateError = err;
    }
    resolveEnd();
  });

  let remainingComp = hasKnownCompSize ? declaredCompSize : null;
  const fedChunks = [];
  let fedStartOffset = 0n;

  const trimConsumedChunks = () => {
    const consumed = BigInt(inflater.bytesWritten);
    while (fedChunks.length > 0) {
      const headLen = BigInt(fedChunks[0].length);
      if (fedStartOffset + headLen <= consumed) {
        fedChunks.shift();
        fedStartOffset += headLen;
      } else {
        break;
      }
    }
  };

  try {
    while (!inflateEnded && !inflateError) {
      if (hasKnownCompSize && remainingComp === 0n) {
        inflater.end();
        await endPromise;
        break;
      }

      const maxRead = hasKnownCompSize
        ? remainingComp > 65536n
          ? 65536
          : Number(remainingComp)
        : 65536;
      const chunk = await reader.readChunk(maxRead);
      if (!chunk) {
        inflater.end();
        await endPromise;
        if (!inflateEnded && !inflateError) {
          throw new Error(
            'Unexpected end of ZIP archive during DEFLATE decompression.',
          );
        }
        break;
      }

      fedChunks.push(chunk);
      totalFed += BigInt(chunk.length);
      if (hasKnownCompSize) {
        remainingComp -= BigInt(chunk.length);
      }

      await new Promise((resolve) => {
        if (inflateEnded || inflateError || inflater.destroyed) {
          resolve();
          return;
        }
        const onEarlyDone = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          inflater.off('end', onEarlyDone);
          inflater.off('error', onEarlyDone);
          inflater.off('close', onEarlyDone);
        };
        inflater.once('end', onEarlyDone);
        inflater.once('error', onEarlyDone);
        inflater.once('close', onEarlyDone);
        inflater.write(chunk, () => {
          cleanup();
          resolve();
        });
      });

      trimConsumedChunks();
      await writeChain;
    }

    await writeChain;

    if (inflateError) {
      throw inflateError;
    }
    if (!inflateEnded) {
      throw new Error('Incomplete DEFLATE stream in ZIP entry.');
    }

    const consumedComp = BigInt(inflater.bytesWritten);
    const unused = totalFed - consumedComp;
    if (unused > 0n) {
      trimConsumedChunks();
      const merged =
        fedChunks.length === 1 ? fedChunks[0] : Buffer.concat(fedChunks);
      const skipInMerged = Number(consumedComp - fedStartOffset);
      if (skipInMerged < 0 || skipInMerged > merged.length) {
        throw new Error(
          'Internal ZIP stream alignment error after DEFLATE entry.',
        );
      }
      const leftover = merged.subarray(skipInMerged);
      if (leftover.length > 0) {
        reader.unshift(leftover);
      }
    }

    if (hasKnownCompSize && consumedComp !== declaredCompSize) {
      throw new Error(
        `ZIP DEFLATE compressed size mismatch (declared ${declaredCompSize}, consumed ${consumedComp}).`,
      );
    }
    if (maxUncompSize !== null && uncompWritten !== maxUncompSize) {
      throw new Error(
        `ZIP DEFLATE uncompressed size mismatch (declared ${maxUncompSize}, actual ${uncompWritten}).`,
      );
    }

    return { compSize: consumedComp, uncompSize: uncompWritten, crc };
  } finally {
    if (!inflater.destroyed) {
      inflater.destroy();
    }
    await writeChain.catch(() => {});
  }
}

async function validateCentralDirectoryAndDrain(reader, extractedByPath) {
  while (true) {
    const sigPeek = await reader.peekExact(4);
    if (!sigPeek) {
      break;
    }
    const sig = sigPeek.readUInt32LE(0);
    if (sig === SIG_CENTRAL_DIR_HEADER) {
      const cdh = await reader.readExact(46);
      const versionMadeBy = cdh.readUInt16LE(4);
      const hostOS = versionMadeBy >> 8;
      const nameLen = cdh.readUInt16LE(28);
      const extraLen = cdh.readUInt16LE(30);
      const commentLen = cdh.readUInt16LE(32);
      const externalAttrs = cdh.readUInt32LE(38);
      const nameBuf = await reader.readExact(nameLen);
      if (extraLen + commentLen > 0) {
        await reader.skip(extraLen + commentLen);
      }

      const unixMode = (externalAttrs >>> 16) & 0o170000;
      if ((hostOS === 3 || hostOS === 19) && unixMode === 0o120000) {
        const rawName = nameBuf.toString('utf8');
        const extracted = extractedByPath.get(rawName);
        if (extracted && extracted.createdFile) {
          try {
            await fs.promises.unlink(extracted.localPath);
          } catch {
            // Ignore cleanup errors
          }
        }
        throw new Error(
          `Unsafe symlink entry rejected in ZIP archive: ${rawName}`,
        );
      }
      continue;
    }

    if (
      sig === SIG_ZIP64_EOCD ||
      sig === SIG_ZIP64_EOCD_LOCATOR ||
      sig === SIG_EOCD
    ) {
      await reader.drain();
      break;
    }

    throw new Error(
      `Unexpected ZIP signature after entries: 0x${sig.toString(16)}`,
    );
  }
}

function decodeDosTimeDate(dosTime, dosDate) {
  const time = Number(dosTime);
  const date = Number(dosDate);
  if (
    !Number.isInteger(time) ||
    !Number.isInteger(date) ||
    time < 0 ||
    date <= 0
  ) {
    return null;
  }
  const year = ((date >>> 9) & 0x7f) + 1980;
  const month = (date >>> 5) & 0x0f;
  const day = date & 0x1f;
  const hours = (time >>> 11) & 0x1f;
  const minutes = (time >>> 5) & 0x3f;
  const seconds = (time & 0x1f) * 2;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hours > 23 ||
    minutes > 59 ||
    seconds > 59
  ) {
    return null;
  }
  const parsed = new Date(year, month - 1, day, hours, minutes, seconds);
  const ms = parsed.getTime();
  if (
    !Number.isFinite(ms) ||
    ms < 0 ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

async function extractZipStream(options) {
  const {
    stream,
    outDir,
    overwrite = false,
    rename = false,
    ensureDir,
    normalizeSafeRelativePath,
    resolveSafeOutputPath,
    onBytes = null,
    onEntry = null,
  } = options;

  const iterable =
    stream && typeof stream.getReader === 'function'
      ? Readable.fromWeb(stream)
      : stream;

  const reader = new AsyncByteReader(iterable, onBytes);
  const downloaded = [];
  const extractedByPath = new Map();

  try {
    while (true) {
      const sigPeek = await reader.peekExact(4);
      if (!sigPeek) {
        throw new Error(
          'Unexpected end of ZIP archive before Central Directory.',
        );
      }
      const sig = sigPeek.readUInt32LE(0);

      if (
        sig === SIG_CENTRAL_DIR_HEADER ||
        sig === SIG_EOCD ||
        sig === SIG_ZIP64_EOCD
      ) {
        await validateCentralDirectoryAndDrain(reader, extractedByPath);
        break;
      }

      if (sig !== SIG_LOCAL_FILE_HEADER) {
        throw new Error(
          `Invalid ZIP local file header signature: 0x${sig.toString(16)}`,
        );
      }

      const lfh = await reader.readExact(30);
      const flags = lfh.readUInt16LE(6);
      const method = lfh.readUInt16LE(8);
      const dosTime = lfh.readUInt16LE(10);
      const dosDate = lfh.readUInt16LE(12);
      const lfhCrc = lfh.readUInt32LE(14);
      const rawCompSize = lfh.readUInt32LE(18);
      const rawUncompSize = lfh.readUInt32LE(22);
      const nameLen = lfh.readUInt16LE(26);
      const extraLen = lfh.readUInt16LE(28);

      if ((flags & FLAG_ENCRYPTED) !== 0) {
        throw new Error('Encrypted ZIP entries are not supported.');
      }
      if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
        throw new Error(`Unsupported ZIP compression method: ${method}`);
      }

      const nameBuf = await reader.readExact(nameLen);
      const extraBuf =
        extraLen > 0 ? await reader.readExact(extraLen) : Buffer.alloc(0);
      const rawName = nameBuf.toString('utf8');

      const { hasZip64, uncompressedSize, compressedSize } =
        parseZip64ExtraField(extraBuf, rawUncompSize, rawCompSize);
      const hasDataDescriptor = (flags & FLAG_DATA_DESCRIPTOR) !== 0;

      // Directory entry (trailing slash)
      if (rawName.endsWith('/')) {
        const trimmedDir = rawName.replace(/\/+$/, '');
        if (!trimmedDir) {
          throw new Error(
            `Unsafe empty/root directory path rejected in ZIP archive: ${rawName}`,
          );
        }
        const { destPath: dirDestPath } = resolveSafeOutputPath(
          outDir,
          trimmedDir,
        );
        await ensureDir(dirDestPath);
        if (method === METHOD_STORED && compressedSize > 0n) {
          throw new Error(
            `Unexpected non-empty directory entry in ZIP archive: ${rawName}`,
          );
        }
        if (hasDataDescriptor) {
          await readAndVerifyDataDescriptor(reader, 0, 0n, 0n, hasZip64);
        }
        continue;
      }

      // Validate entry path before creating directories or opening files
      const safeRel = normalizeSafeRelativePath(rawName);
      const { destPath } = resolveSafeOutputPath(outDir, safeRel);
      await ensureDir(path.dirname(destPath));

      const { fileStream, createdFile, localPath } = await openOutputFileStream(
        destPath,
        overwrite,
        { rename },
      );
      let entryResult;

      try {
        if (method === METHOD_STORED) {
          if (!hasDataDescriptor && compressedSize !== uncompressedSize) {
            throw new Error(
              `Invalid stored ZIP entry "${safeRel}": compressed size (${compressedSize}) differs from uncompressed size (${uncompressedSize}).`,
            );
          }

          if (
            hasDataDescriptor &&
            compressedSize === 0n &&
            uncompressedSize === 0n
          ) {
            entryResult = await extractStoredUnknownLength(
              reader,
              fileStream,
              hasZip64,
            );
          } else {
            entryResult = await extractStoredFixedLength(
              reader,
              fileStream,
              compressedSize,
            );
            if (hasDataDescriptor) {
              await readAndVerifyDataDescriptor(
                reader,
                entryResult.crc,
                entryResult.compSize,
                entryResult.uncompSize,
                hasZip64,
              );
            } else if (entryResult.crc !== lfhCrc >>> 0) {
              throw new Error(
                `ZIP CRC-32 mismatch for "${safeRel}" (expected 0x${lfhCrc.toString(16)}, got 0x${entryResult.crc.toString(16)}).`,
              );
            }
          }
        } else {
          entryResult = await extractDeflateEntry(reader, fileStream, {
            hasDataDescriptor,
            declaredCompSize: compressedSize,
            declaredUncompSize: uncompressedSize,
          });
          if (hasDataDescriptor) {
            await readAndVerifyDataDescriptor(
              reader,
              entryResult.crc,
              entryResult.compSize,
              entryResult.uncompSize,
              hasZip64,
            );
          } else if (entryResult.crc !== lfhCrc >>> 0) {
            throw new Error(
              `ZIP CRC-32 mismatch for "${safeRel}" (expected 0x${lfhCrc.toString(16)}, got 0x${entryResult.crc.toString(16)}).`,
            );
          }
        }

        await closeOutputFileStream(fileStream);
        const entryMtime = decodeDosTimeDate(dosTime, dosDate);
        if (entryMtime) {
          try {
            await fs.promises.utimes(localPath, entryMtime, entryMtime);
          } catch {
            // Ignore utimes errors on filesystems that do not support timestamp updates
          }
        }
      } catch (entryErr) {
        await cleanupOutputFileStream(fileStream, localPath, {
          createdFile,
          overwrite,
        });
        throw entryErr;
      }

      const record = {
        remotePath: safeRel,
        localPath,
        size: Number(entryResult.uncompSize),
      };
      downloaded.push(record);
      extractedByPath.set(rawName, { localPath, createdFile });
      if (typeof onEntry === 'function') {
        await onEntry({ ...record, count: downloaded.length });
      }
    }

    return downloaded;
  } catch (err) {
    await reader.close();
    throw err;
  }
}

module.exports = {
  DEFAULT_MAX_RENAME_ATTEMPTS,
  buildRenamedCandidatePath,
  computeCrc32,
  decodeDosTimeDate,
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
  extractZipStream,
};
