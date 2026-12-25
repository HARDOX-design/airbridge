const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const deflateRawAsync = promisify(zlib.deflateRaw);
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === 'function';
const ZIP_STREAM_HWM = 4 * 1024 * 1024;
const PREFETCH_ENTRY_MAX_BYTES = 4 * 1024 * 1024;
const STORED_PREFETCH_MAX_BYTES = PREFETCH_ENTRY_MAX_BYTES;
const STORED_PREFETCH_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const COMPRESSED_PREFETCH_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const STORED_PREFETCH_CONCURRENCY = 16;
const PREFETCH_CONCURRENCY = 28;
const COALESCE_WRITE_BYTES = 1024 * 1024;
const DEFLATE_LEVEL = 1;
const FLAG_UTF8 = 0x0800;
const FLAG_DATA_DESCRIPTOR = 0x0008;

/**
 * Formats already strongly compressed or dense media/archive containers where DEFLATE
 * wastes CPU for negligible savings. Everything else compresses losslessly.
 */
const INCOMPRESSIBLE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.heic',
  '.heif',
  '.avif',
  '.bmp',
  '.tif',
  '.tiff',
  '.raw',
  '.cr2',
  '.cr3',
  '.nef',
  '.arw',
  '.dng',
  '.orf',
  '.rw2',
  '.psd',
  '.psb',
  '.ai',
  '.mp4',
  '.mov',
  '.m4v',
  '.mkv',
  '.avi',
  '.webm',
  '.wmv',
  '.flv',
  '.mp3',
  '.aac',
  '.m4a',
  '.ogg',
  '.opus',
  '.flac',
  '.wma',
  '.wav',
  '.aif',
  '.aiff',
  '.caf',
  '.zip',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.zst',
  '.br',
  '.lz4',
  '.7z',
  '.rar',
  '.tar',
  '.apk',
  '.xapk',
  '.apkm',
  '.apks',
  '.aab',
  '.obb',
  '.ipa',
  '.jar',
  '.war',
  '.woff',
  '.woff2',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  '.exe',
  '.msi',
  '.appimage',
  '.iso',
  '.img',
  '.vmdk',
  '.ova',
  '.vhd',
  '.vhdx',
  '.pdf',
  '.bin',
  '.db',
  '.sqlite',
]);

function isCompressiblePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return !INCOMPRESSIBLE_EXTS.has(ext);
}

/**
 * Converts a JS millisecond timestamp into MS-DOS packed time and date fields.
 */
function toDosTimeDate(mtimeMs) {
  const d = new Date(mtimeMs || Date.now());
  const time =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const year = Math.min(127, Math.max(0, d.getFullYear() - 1980));
  const date =
    ((year & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { time, date };
}

function compareArchiveName(a, b) {
  if (a.archiveName < b.archiveName) return -1;
  if (a.archiveName > b.archiveName) return 1;
  return 0;
}

/**
 * Non-blocking async parallel archive entry collector for huge folders.
 */
async function collectArchiveEntriesAsync(dirPath, prefixDir = '') {
  const entries = [];
  const queue = [dirPath];

  while (queue.length > 0) {
    const batchDirs = queue.splice(0, 16);
    await Promise.all(
      batchDirs.map(async (current) => {
        let dirents;
        try {
          dirents = await fs.promises.readdir(current, { withFileTypes: true });
        } catch {
          return;
        }
        const statJobs = [];
        for (const dirent of dirents) {
          const name = dirent.name;
          if (
            name.startsWith('.') ||
            name === 'Thumbs.db' ||
            name.endsWith('.part')
          )
            continue;
          const full = path.join(current, name);
          if (dirent.isDirectory()) {
            queue.push(full);
          } else if (dirent.isFile()) {
            statJobs.push(full);
          }
        }
        for (let i = 0; i < statJobs.length; i += 32) {
          const chunk = statJobs.slice(i, i + 32);
          await Promise.all(
            chunk.map(async (full) => {
              let st;
              try {
                st = await fs.promises.lstat(full);
              } catch {
                return;
              }
              if (st.isDirectory()) {
                queue.push(full);
              } else if (st.isFile()) {
                const rel = path.relative(dirPath, full).replace(/\\/g, '/');
                const archiveName = prefixDir ? `${prefixDir}/${rel}` : rel;
                entries.push({
                  fullPath: full,
                  archiveName: archiveName.replace(/^\/+/, ''),
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                });
              }
            }),
          );
        }
      }),
    );
  }
  entries.sort(compareArchiveName);
  return entries;
}

/**
 * Computes exact byte offsets and deterministic Content-Length for a stored ZIP stream.
 */
function buildStoredZipPlan(entries) {
  let offset = 0n;
  let cdSize = 0n;
  const plan = [];

  for (const e of entries) {
    const cleanName = String(e.archiveName || 'file').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const sizeNum = Math.max(0, Number(e.size) || 0);
    const size = BigInt(sizeNum);
    const needZip64 = size >= 0xffffffffn || offset >= 0xffffffffn;
    const localExtraLen = needZip64 ? 20 : 0;
    const localHeaderLen = 30n + BigInt(nameBuf.length) + BigInt(localExtraLen);
    const descLen = needZip64 ? 24n : 16n;

    const needCdSize64 = size >= 0xffffffffn;
    const needCdOff64 = offset >= 0xffffffffn;
    const cdExtraPayload = (needCdSize64 ? 16 : 0) + (needCdOff64 ? 8 : 0);
    const cdExtraLen = cdExtraPayload > 0 ? 4 + cdExtraPayload : 0;

    const dataStart = offset + localHeaderLen;
    const dataEnd = dataStart + size;
    const endOffset = dataEnd + descLen;

    plan.push({
      fullPath: e.fullPath,
      mtimeMs: e.mtimeMs || 0,
      nameBuf,
      sizeNum,
      size,
      compSizeNum: sizeNum,
      compSize: size,
      method: 0,
      hasDescriptor: true,
      offset,
      dataStart,
      dataEnd,
      endOffset,
      needZip64,
      needCdUncomp64: needCdSize64,
      needCdComp64: needCdSize64,
      needCdOff64,
      cdExtraPayload,
      cdExtraLen,
      dos: toDosTimeDate(e.mtimeMs),
      crc: 0,
      crcComputed: sizeNum === 0,
      crcSlices: null,
    });

    offset = endOffset;
    cdSize += 46n + BigInt(nameBuf.length) + BigInt(cdExtraLen);
  }

  const cdOffset = offset;
  const needZip64Eocd =
    plan.length >= 0xffff || cdSize >= 0xffffffffn || cdOffset >= 0xffffffffn;
  const totalBytes = cdOffset + cdSize + (needZip64Eocd ? 56n + 20n : 0n) + 22n;

  return {
    plan,
    cdOffset,
    cdSize,
    needZip64Eocd,
    totalBytes,
    activeRanges: new Set(),
  };
}

function writeWithBackpressure(res, buf, signal) {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.reject(new Error('Stream aborted'));
  }
  if (res.write(buf)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Response closed'));
    };
    const onError = (err) => {
      cleanup();
      reject(err || new Error('Response write error'));
    };
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onError);
  });
}

/**
 * Coalesces small ZIP headers/entries into bounded HTTP socket writes to avoid per-file framing overhead.
 * Uses up to 1 MiB batches when unthrottled and up to the active bandwidthLimiter slice size when throttled,
 * cancelling cleanly via signal/abortSignal.
 */
function createCoalescedWriter(
  res,
  signal,
  bandwidthLimiter = null,
  abortSignal = null,
) {
  let pendingChunks = [];
  let pendingBytes = 0;
  const streamLease =
    bandwidthLimiter && typeof bandwidthLimiter.acquireStream === 'function'
      ? bandwidthLimiter.acquireStream(abortSignal)
      : null;

  const isAborted = () =>
    Boolean(signal.aborted || (abortSignal && abortSignal.aborted));

  const discardPending = () => {
    pendingChunks = [];
    pendingBytes = 0;
  };

  const getLimiterSliceSize = () => {
    if (typeof bandwidthLimiter.getSliceSize === 'function') {
      const size = bandwidthLimiter.getSliceSize();
      if (Number.isFinite(size) && size > 0) return size;
    }
    return 64 * 1024;
  };

  const getCoalesceThreshold = () => {
    if (!bandwidthLimiter || bandwidthLimiter.getRate() <= 0) {
      return COALESCE_WRITE_BYTES;
    }
    return Math.min(COALESCE_WRITE_BYTES, getLimiterSliceSize());
  };

  const writePaced = async (buf) => {
    if (!buf || buf.length === 0 || isAborted()) return;
    if (!bandwidthLimiter || bandwidthLimiter.getRate() <= 0) {
      await writeWithBackpressure(res, buf, signal);
      return;
    }
    let offset = 0;
    while (offset < buf.length) {
      if (isAborted()) {
        return;
      }
      if (bandwidthLimiter.getRate() <= 0) {
        const rest = offset === 0 ? buf : buf.subarray(offset);
        await writeWithBackpressure(res, rest, signal);
        return;
      }
      const sliceSize = getLimiterSliceSize();
      const end = Math.min(buf.length, offset + sliceSize);
      const slice =
        offset === 0 && end === buf.length ? buf : buf.subarray(offset, end);
      try {
        if (streamLease) {
          await streamLease.consume(slice.length);
        } else {
          await bandwidthLimiter.consume(slice.length, abortSignal);
        }
      } catch (err) {
        if (
          isAborted() ||
          (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
        ) {
          return;
        }
        throw err;
      }
      if (isAborted()) {
        return;
      }
      await writeWithBackpressure(res, slice, signal);
      offset = end;
    }
  };

  const flush = async () => {
    if (pendingBytes === 0) return;
    if (isAborted()) {
      discardPending();
      return;
    }
    const batch =
      pendingChunks.length === 1
        ? pendingChunks[0]
        : Buffer.concat(pendingChunks, pendingBytes);
    discardPending();
    await writePaced(batch);
  };

  const write = async (buf) => {
    if (!buf || buf.length === 0) return;
    if (isAborted()) {
      discardPending();
      return;
    }
    const threshold = getCoalesceThreshold();
    if (buf.length >= threshold) {
      await flush();
      if (isAborted()) {
        discardPending();
        return;
      }
      await writePaced(buf);
      return;
    }
    if (pendingBytes > 0 && pendingBytes + buf.length > threshold) {
      await flush();
      if (isAborted()) {
        discardPending();
        return;
      }
    }
    pendingChunks.push(buf);
    pendingBytes += buf.length;
    if (pendingBytes >= getCoalesceThreshold()) {
      await flush();
    }
  };

  const release = () => {
    discardPending();
    if (streamLease) {
      streamLease.release();
    }
  };

  return { write, flush, release };
}

function buildLocalFileHeader(item) {
  const flags = item.hasDescriptor
    ? FLAG_UTF8 | FLAG_DATA_DESCRIPTOR
    : FLAG_UTF8;
  const buf = Buffer.allocUnsafe(
    30 + item.nameBuf.length + (item.needZip64 ? 20 : 0),
  );
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(item.needZip64 ? 45 : 20, 4);
  buf.writeUInt16LE(flags, 6);
  buf.writeUInt16LE(item.method || 0, 8);
  buf.writeUInt16LE(item.dos.time, 10);
  buf.writeUInt16LE(item.dos.date, 12);
  buf.writeUInt32LE(item.hasDescriptor ? 0 : item.crc >>> 0, 14);
  buf.writeUInt32LE(
    item.hasDescriptor
      ? item.needZip64
        ? 0xffffffff
        : item.sizeNum
      : item.needZip64
        ? 0xffffffff
        : item.compSizeNum,
    18,
  );
  buf.writeUInt32LE(item.needZip64 ? 0xffffffff : item.sizeNum, 22);
  buf.writeUInt16LE(item.nameBuf.length, 26);
  buf.writeUInt16LE(item.needZip64 ? 20 : 0, 28);
  item.nameBuf.copy(buf, 30);

  if (item.needZip64) {
    const ex = 30 + item.nameBuf.length;
    buf.writeUInt16LE(0x0001, ex);
    buf.writeUInt16LE(16, ex + 2);
    buf.writeBigUInt64LE(item.size, ex + 4);
    buf.writeBigUInt64LE(
      item.hasDescriptor ? item.size : item.compSize,
      ex + 12,
    );
  }
  return buf;
}

function buildDataDescriptor(item) {
  if (item.needZip64) {
    const dd = Buffer.allocUnsafe(24);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(item.crc >>> 0, 4);
    dd.writeBigUInt64LE(item.compSize, 8);
    dd.writeBigUInt64LE(item.size, 16);
    return dd;
  }
  const dd = Buffer.allocUnsafe(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(item.crc >>> 0, 4);
  dd.writeUInt32LE(item.compSizeNum, 8);
  dd.writeUInt32LE(item.sizeNum, 12);
  return dd;
}

function buildCentralDirectoryBuffer(plan) {
  let cdOffset = 0n;
  for (const item of plan) {
    if (item.nextOffset && item.nextOffset > cdOffset)
      cdOffset = item.nextOffset;
  }
  const last = plan[plan.length - 1];
  if (last && last.endOffset !== undefined) {
    cdOffset = last.endOffset;
  }

  let cdSize = 0n;
  const parts = [];
  for (const item of plan) {
    const needCdUncomp64 = item.size >= 0xffffffffn;
    const needCdComp64 = item.compSize >= 0xffffffffn;
    const needCdOff64 = item.offset >= 0xffffffffn;
    const cdExtraPayload =
      (needCdUncomp64 ? 8 : 0) + (needCdComp64 ? 8 : 0) + (needCdOff64 ? 8 : 0);
    const cdExtraLen = cdExtraPayload > 0 ? 4 + cdExtraPayload : 0;
    const flags = item.hasDescriptor
      ? FLAG_UTF8 | FLAG_DATA_DESCRIPTOR
      : FLAG_UTF8;

    const cd = Buffer.allocUnsafe(46 + item.nameBuf.length + cdExtraLen);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 45, 4);
    cd.writeUInt16LE(
      item.needZip64 || needCdUncomp64 || needCdComp64 || needCdOff64 ? 45 : 20,
      6,
    );
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(item.method || 0, 10);
    cd.writeUInt16LE(item.dos.time, 12);
    cd.writeUInt16LE(item.dos.date, 14);
    cd.writeUInt32LE(item.crc >>> 0, 16);
    cd.writeUInt32LE(needCdComp64 ? 0xffffffff : Number(item.compSize), 20);
    cd.writeUInt32LE(needCdUncomp64 ? 0xffffffff : Number(item.size), 24);
    cd.writeUInt16LE(item.nameBuf.length, 28);
    cd.writeUInt16LE(cdExtraLen, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(needCdOff64 ? 0xffffffff : Number(item.offset), 42);
    item.nameBuf.copy(cd, 46);

    if (cdExtraLen > 0) {
      let ex = 46 + item.nameBuf.length;
      cd.writeUInt16LE(0x0001, ex);
      cd.writeUInt16LE(cdExtraPayload, ex + 2);
      ex += 4;
      if (needCdUncomp64) {
        cd.writeBigUInt64LE(item.size, ex);
        ex += 8;
      }
      if (needCdComp64) {
        cd.writeBigUInt64LE(item.compSize, ex);
        ex += 8;
      }
      if (needCdOff64) {
        cd.writeBigUInt64LE(item.offset, ex);
      }
    }
    cdSize += BigInt(cd.length);
    parts.push(cd);
  }

  const needZip64Eocd =
    plan.length >= 0xffff || cdSize >= 0xffffffffn || cdOffset >= 0xffffffffn;

  if (needZip64Eocd) {
    const z64 = Buffer.allocUnsafe(56 + 20);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE((3 << 8) | 45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(plan.length), 24);
    z64.writeBigUInt64LE(BigInt(plan.length), 32);
    z64.writeBigUInt64LE(cdSize, 40);
    z64.writeBigUInt64LE(cdOffset, 48);
    z64.writeUInt32LE(0x07064b50, 56);
    z64.writeUInt32LE(0, 60);
    z64.writeBigUInt64LE(cdOffset + cdSize, 64);
    z64.writeUInt32LE(1, 72);
    parts.push(z64);
  }

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(plan.length >= 0xffff ? 0xffff : plan.length, 8);
  eocd.writeUInt16LE(plan.length >= 0xffff ? 0xffff : plan.length, 10);
  eocd.writeUInt32LE(cdSize >= 0xffffffffn ? 0xffffffff : Number(cdSize), 12);
  eocd.writeUInt32LE(
    cdOffset >= 0xffffffffn ? 0xffffffff : Number(cdOffset),
    16,
  );
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);

  return Buffer.concat(parts);
}

const ENTRY_CRC_CACHE = new Map();
const INFLIGHT_ENTRY_CRCS = new Map();
const MAX_ENTRY_CRC_CACHE = 4096;
const MAX_ITEM_CRC_SLICES = 32;

function getEntryCrcCacheKey(item) {
  return `${item.fullPath}:${item.sizeNum}:${item.mtimeMs || 0}`;
}

function setEntryCrcCache(cacheKey, crc) {
  if (ENTRY_CRC_CACHE.has(cacheKey)) {
    ENTRY_CRC_CACHE.delete(cacheKey);
  } else if (ENTRY_CRC_CACHE.size >= MAX_ENTRY_CRC_CACHE) {
    const oldest = ENTRY_CRC_CACHE.keys().next().value;
    if (oldest !== undefined) ENTRY_CRC_CACHE.delete(oldest);
  }
  ENTRY_CRC_CACHE.set(cacheKey, crc >>> 0);
}

function recordEntryCrc(item, crc) {
  const finalCrc = crc >>> 0;
  item.crc = finalCrc;
  item.crcComputed = true;
  item.crcSlices = null;
  if (item.sizeNum > 0) {
    setEntryCrcCache(getEntryCrcCacheKey(item), finalCrc);
  }
}

function gf2MatrixTimes(mat, vec) {
  let sum = 0;
  let idx = 0;
  let v = vec >>> 0;
  while (v !== 0) {
    if (v & 1) sum ^= mat[idx];
    v >>>= 1;
    idx++;
  }
  return sum >>> 0;
}

function gf2MatrixSquare(square, mat) {
  for (let n = 0; n < 32; n++) {
    square[n] = gf2MatrixTimes(mat, mat[n]);
  }
}

/**
 * Combines two IEEE 802.3 CRC-32 values for contiguous byte sequences A and B
 * where len2 is the byte length of B (equivalent to zlib crc32_combine).
 */
function crc32Combine(crc1, crc2, len2) {
  let remaining = typeof len2 === 'bigint' ? len2 : BigInt(len2);
  if (remaining <= 0n) return crc1 >>> 0;

  const odd = new Uint32Array(32);
  const even = new Uint32Array(32);

  odd[0] = 0xedb88320;
  let row = 1;
  for (let n = 1; n < 32; n++) {
    odd[n] = row;
    row <<= 1;
  }

  gf2MatrixSquare(even, odd);
  gf2MatrixSquare(odd, even);

  let c1 = crc1 >>> 0;
  while (remaining > 0n) {
    gf2MatrixSquare(even, odd);
    if ((remaining & 1n) === 1n) {
      c1 = gf2MatrixTimes(even, c1);
    }
    remaining >>= 1n;
    if (remaining === 0n) break;

    gf2MatrixSquare(odd, even);
    if ((remaining & 1n) === 1n) {
      c1 = gf2MatrixTimes(odd, c1);
    }
    remaining >>= 1n;
  }

  return (c1 ^ (crc2 >>> 0)) >>> 0;
}

function recordEntryCrcSlice(item, start, end, crc) {
  if (item.crcComputed || item.sizeNum <= 0) return true;
  if (start === 0 && end === item.sizeNum - 1) {
    recordEntryCrc(item, crc);
    return true;
  }
  if (!item.crcSlices) {
    item.crcSlices = [];
  }
  if (item.crcSlices.length >= MAX_ITEM_CRC_SLICES) return false;
  if (!item.crcSlices.some((s) => s.start === start && s.end === end)) {
    item.crcSlices.push({ start, end, crc: crc >>> 0 });
  }
  if (item.crcSlices.length < 2) return false;

  const sorted = item.crcSlices
    .slice()
    .sort((a, b) => a.start - b.start || b.end - a.end);
  let cursor = 0;
  let combined = 0;
  for (const s of sorted) {
    if (s.start < cursor) continue;
    if (s.start > cursor) return false;
    combined =
      cursor === 0 ? s.crc : crc32Combine(combined, s.crc, s.end - s.start + 1);
    cursor = s.end + 1;
    if (cursor >= item.sizeNum) break;
  }
  if (cursor === item.sizeNum) {
    recordEntryCrc(item, combined);
    return true;
  }
  return false;
}

async function computeEntryCrcAsync(item) {
  if (item.sizeNum === 0) return 0;
  if (item.crcComputed) return item.crc >>> 0;

  const cacheKey = getEntryCrcCacheKey(item);
  const cached = ENTRY_CRC_CACHE.get(cacheKey);
  if (cached !== undefined) {
    ENTRY_CRC_CACHE.delete(cacheKey);
    ENTRY_CRC_CACHE.set(cacheKey, cached);
    return cached;
  }

  const inflight = INFLIGHT_ENTRY_CRCS.get(cacheKey);
  if (inflight) {
    return inflight.promise;
  }

  const inflightToken = Symbol('inflight');
  const promise = (async () => {
    let crc = 0;
    const rs = fs.createReadStream(item.fullPath, {
      start: 0,
      end: item.sizeNum - 1,
      highWaterMark: ZIP_STREAM_HWM,
    });
    let readBytes = 0;
    for await (const chunk of rs) {
      crc = zlib.crc32(chunk, crc);
      readBytes += chunk.length;
    }
    if (readBytes !== item.sizeNum) {
      throw new Error(`Entry size changed during ZIP stream: ${item.fullPath}`);
    }
    const finalCrc = crc >>> 0;
    setEntryCrcCache(cacheKey, finalCrc);
    return finalCrc;
  })();

  INFLIGHT_ENTRY_CRCS.set(cacheKey, { promise, token: inflightToken });
  try {
    return await promise;
  } finally {
    const active = INFLIGHT_ENTRY_CRCS.get(cacheKey);
    if (active && active.token === inflightToken) {
      INFLIGHT_ENTRY_CRCS.delete(cacheKey);
    }
  }
}

async function populatePlanCrcs(items, signal, concurrency = 8) {
  const pending = items.filter((it) => it.sizeNum > 0 && !it.crcComputed);
  if (pending.length === 0) return;
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, pending.length) },
    async () => {
      while (cursor < pending.length && !signal.aborted) {
        const item = pending[cursor++];
        if (item.crcComputed) continue;
        const crc = await computeEntryCrcAsync(item);
        recordEntryCrc(item, crc);
      }
    },
  );
  await Promise.all(workers);
}

function isStoredZipPlan(value) {
  return Boolean(
    value &&
    !Array.isArray(value) &&
    Array.isArray(value.plan) &&
    typeof value.cdOffset === 'bigint' &&
    typeof value.totalBytes === 'bigint',
  );
}

function findFirstOverlappingIndex(plan, rStart) {
  let lo = 0;
  let hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (plan[mid].endOffset <= rStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

async function waitForSiblingRanges(siblings, res, signal) {
  if (siblings.length === 0 || signal.aborted) return;
  const allDone = Promise.all(siblings);
  await new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      res.off('close', done);
      resolve();
    };
    res.on('close', done);
    allDone.then(done, done);
  });
}

function parseSingleByteRange(rangeHeader, totalBytes) {
  if (!rangeHeader || typeof rangeHeader !== 'string' || totalBytes <= 0n)
    return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return { invalid: true };
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return { invalid: true };

  let start;
  let end;
  if (!rawStart) {
    const suffixLen = BigInt(rawEnd);
    if (suffixLen <= 0n) return { invalid: true };
    start = suffixLen >= totalBytes ? 0n : totalBytes - suffixLen;
    end = totalBytes - 1n;
  } else {
    start = BigInt(rawStart);
    end = rawEnd ? BigInt(rawEnd) : totalBytes - 1n;
    if (end >= totalBytes) end = totalBytes - 1n;
  }
  if (start < 0n || start >= totalBytes || end < start) {
    return { invalid: true };
  }
  return { start, end };
}

function sliceForRange(buf, bufStart, rangeStart, rangeEnd) {
  const bufEnd = bufStart + BigInt(buf.length) - 1n;
  if (bufEnd < rangeStart || bufStart > rangeEnd) return null;
  const lo = bufStart < rangeStart ? Number(rangeStart - bufStart) : 0;
  const hi = bufEnd > rangeEnd ? Number(rangeEnd - bufStart) + 1 : buf.length;
  return lo === 0 && hi === buf.length ? buf : buf.subarray(lo, hi);
}

/**
 * Bounds async file prefetching for stored ZIP streaming by both entry count and total buffered bytes.
 */
function createStoredZipPrefetcher({ startIdx, plan, signal, shouldPrefetch }) {
  const inflight = new Map();
  let nextIdx = startIdx;
  let queuedBytes = 0;

  const pump = () => {
    while (
      inflight.size < STORED_PREFETCH_CONCURRENCY &&
      nextIdx < plan.length &&
      !signal.aborted
    ) {
      const candidate = plan[nextIdx];
      if (!shouldPrefetch(candidate)) {
        nextIdx++;
        continue;
      }
      if (
        queuedBytes + candidate.sizeNum > STORED_PREFETCH_MAX_TOTAL_BYTES &&
        inflight.size > 0
      ) {
        break;
      }
      const idx = nextIdx++;
      queuedBytes += candidate.sizeNum;
      const entrySize = candidate.sizeNum;
      const p = fs.promises.readFile(candidate.fullPath).then((buf) => {
        if (buf.length !== entrySize) {
          throw new Error(
            `Entry size changed during ZIP stream: ${candidate.fullPath}`,
          );
        }
        const crc = zlib.crc32(buf) >>> 0;
        return { buf, crc };
      });
      p.catch(() => {});
      inflight.set(idx, { promise: p, bytes: entrySize });
    }
  };

  const take = async (idx) => {
    const slot = inflight.get(idx);
    if (!slot) return null;
    inflight.delete(idx);
    try {
      return await slot.promise;
    } finally {
      queuedBytes = Math.max(0, queuedBytes - slot.bytes);
      pump();
    }
  };

  return {
    pump,
    has: (idx) => inflight.has(idx),
    take,
  };
}

/**
 * Overlaps opening and reading the first 4MB slice of the next >4MB file while the current entry streams.
 */
function createLargeEntryHeadPrefetcher(plan, signal) {
  let prefetchedIdx = -1;
  let prefetchedPromise = null;

  const findNextLargeIdx = (afterIdx) => {
    for (let i = afterIdx + 1; i < plan.length; i++) {
      if (plan[i].sizeNum > STORED_PREFETCH_MAX_BYTES) return i;
    }
    return -1;
  };

  const pumpAfter = (afterIdx) => {
    const idx = findNextLargeIdx(afterIdx);
    if (idx < 0 || signal.aborted) return;
    if (prefetchedIdx === idx && prefetchedPromise) return;
    const candidate = plan[idx];
    prefetchedIdx = idx;
    const headLen = Math.min(ZIP_STREAM_HWM, candidate.sizeNum);
    prefetchedPromise = (async () => {
      let fh = null;
      try {
        fh = await fs.promises.open(candidate.fullPath, 'r');
        const buf = Buffer.allocUnsafe(headLen);
        let totalRead = 0;
        while (totalRead < headLen && !signal.aborted) {
          const { bytesRead } = await fh.read(
            buf,
            totalRead,
            headLen - totalRead,
            totalRead,
          );
          if (bytesRead === 0) break;
          totalRead += bytesRead;
        }
        const headBuf =
          totalRead === headLen ? buf : buf.subarray(0, totalRead);
        const headCrc = totalRead > 0 ? zlib.crc32(headBuf, 0) : 0;
        return { headBuf, bytesRead: totalRead, headCrc };
      } finally {
        if (fh) {
          await fh.close().catch(() => {});
        }
      }
    })();
    prefetchedPromise.catch(() => {});
  };

  const take = async (idx) => {
    if (prefetchedIdx !== idx || !prefetchedPromise) return null;
    const p = prefetchedPromise;
    prefetchedIdx = -1;
    prefetchedPromise = null;
    return await p;
  };

  const dispose = async () => {
    if (!prefetchedPromise) return;
    const p = prefetchedPromise;
    prefetchedIdx = -1;
    prefetchedPromise = null;
    await p.catch(() => {});
  };

  return {
    pumpAfter,
    has: (idx) => prefetchedIdx === idx && Boolean(prefetchedPromise),
    take,
    dispose,
  };
}

/**
 * Streams an uncompressed STORED ZIP with exact Content-Length, Accept-Ranges: bytes,
 * hardware-accelerated CRC-32, coalesced small-file writes, and 206 byte-range support.
 */
async function streamStoredZipResponse(entriesOrPlan, req, res, options = {}) {
  const bandwidthLimiter =
    options && options.bandwidthLimiter ? options.bandwidthLimiter : null;
  if (!HAS_NATIVE_CRC32) {
    throw new Error('zlib.crc32 unavailable on this Node runtime');
  }

  const zipPlan = isStoredZipPlan(entriesOrPlan)
    ? entriesOrPlan
    : buildStoredZipPlan(entriesOrPlan);
  if (!zipPlan.activeRanges) {
    zipPlan.activeRanges = new Set();
  }
  const { plan, cdOffset, totalBytes } = zipPlan;
  const rangeSpec =
    req && req.headers
      ? parseSingleByteRange(req.headers.range, totalBytes)
      : null;

  if (rangeSpec && rangeSpec.invalid) {
    if (!res.headersSent) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${totalBytes.toString()}`);
      res.setHeader('Content-Length', '0');
    }
    res.end();
    return;
  }

  if (!res.headersSent) {
    res.setHeader('Accept-Ranges', 'bytes');
    if (rangeSpec) {
      const len = rangeSpec.end - rangeSpec.start + 1n;
      res.statusCode = 206;
      res.setHeader(
        'Content-Range',
        `bytes ${rangeSpec.start.toString()}-${rangeSpec.end.toString()}/${totalBytes.toString()}`,
      );
      res.setHeader('Content-Length', len.toString());
    } else {
      res.setHeader('Content-Length', totalBytes.toString());
    }
  }
  res.socket?.setNoDelay?.(true);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const signal = { aborted: false };
  const abortController = new AbortController();
  let activeReadStream = null;
  const onAbort = () => {
    signal.aborted = true;
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    if (activeReadStream) {
      try {
        activeReadStream.destroy();
      } catch {}
      activeReadStream = null;
    }
  };
  res.on('close', onAbort);

  const {
    write: writeCoalesced,
    flush: flushCoalesced,
    release: releaseCoalesced,
  } = createCoalescedWriter(
    res,
    signal,
    bandwidthLimiter,
    abortController.signal,
  );

  try {
    if (rangeSpec) {
      const { start: rStart, end: rEnd } = rangeSpec;
      let resolveRangeToken = null;
      const rangeToken = {
        rStart,
        rEnd,
        promise: new Promise((resolve) => {
          resolveRangeToken = resolve;
        }),
      };
      let rangeTokenActive = true;
      const finishRangeToken = () => {
        if (!rangeTokenActive) return;
        rangeTokenActive = false;
        zipPlan.activeRanges.delete(rangeToken);
        if (resolveRangeToken) resolveRangeToken();
      };
      zipPlan.activeRanges.add(rangeToken);

      try {
        const firstIdx = findFirstOverlappingIndex(plan, rStart);
        const rangePrefetch = createStoredZipPrefetcher({
          startIdx: firstIdx,
          plan,
          signal,
          shouldPrefetch: (candidate) =>
            candidate.offset <= rEnd &&
            candidate.sizeNum > 0 &&
            candidate.sizeNum <= STORED_PREFETCH_MAX_BYTES &&
            rStart <= candidate.dataStart &&
            rEnd >= candidate.dataEnd - 1n,
        });

        rangePrefetch.pump();

        for (let idx = firstIdx; idx < plan.length; idx++) {
          if (signal.aborted) break;
          const item = plan[idx];
          if (item.offset > rEnd) break;

          if (rStart < item.dataStart && rEnd >= item.offset) {
            const lfh = buildLocalFileHeader(item);
            const part = sliceForRange(lfh, item.offset, rStart, rEnd);
            await writeCoalesced(part);
          }

          if (
            item.sizeNum > 0 &&
            rStart < item.dataEnd &&
            rEnd >= item.dataStart
          ) {
            const fStart =
              rStart > item.dataStart ? Number(rStart - item.dataStart) : 0;
            const fEnd =
              rEnd < item.dataEnd - 1n
                ? Number(rEnd - item.dataStart)
                : item.sizeNum - 1;
            const isFullEntry = fStart === 0 && fEnd === item.sizeNum - 1;

            if (rangePrefetch.has(idx)) {
              const prefetched = await rangePrefetch.take(idx);
              if (signal.aborted) break;
              recordEntryCrc(item, prefetched.crc);
              await writeCoalesced(prefetched.buf);
            } else {
              rangePrefetch.pump();
              const expected = fEnd - fStart + 1;
              if (expected >= COALESCE_WRITE_BYTES) {
                await flushCoalesced();
              }
              const rs = fs.createReadStream(item.fullPath, {
                start: fStart,
                end: fEnd,
                highWaterMark: ZIP_STREAM_HWM,
              });
              activeReadStream = rs;
              let streamedBytes = 0;
              let sliceCrc = 0;
              for await (const chunk of rs) {
                if (signal.aborted) break;
                sliceCrc = zlib.crc32(chunk, sliceCrc);
                streamedBytes += chunk.length;
                await writeCoalesced(chunk);
              }
              activeReadStream = null;
              if (signal.aborted) break;
              if (streamedBytes !== expected) {
                throw new Error(
                  `Entry size changed during ZIP range stream: ${item.fullPath}`,
                );
              }
              if (isFullEntry) {
                recordEntryCrc(item, sliceCrc >>> 0);
              } else {
                recordEntryCrcSlice(item, fStart, fEnd, sliceCrc >>> 0);
              }
            }
          } else {
            rangePrefetch.pump();
          }

          if (rStart < item.endOffset && rEnd >= item.dataEnd) {
            if (item.sizeNum > 0 && !item.crcComputed) {
              // Wait for any strictly earlier active sibling ranges covering this split entry
              // so their inline CRC slices can be combined without re-reading the file from disk.
              const earlierSiblings = [];
              for (const active of zipPlan.activeRanges) {
                if (
                  active !== rangeToken &&
                  active.rStart < rStart &&
                  active.rEnd >= item.dataStart
                ) {
                  earlierSiblings.push(active.promise);
                }
              }
              if (earlierSiblings.length > 0) {
                await waitForSiblingRanges(earlierSiblings, res, signal);
              }
              if (signal.aborted) break;
              if (!item.crcComputed) {
                const crc = await computeEntryCrcAsync(item);
                recordEntryCrc(item, crc);
              }
            }
            const dd = buildDataDescriptor(item);
            const part = sliceForRange(dd, item.dataEnd, rStart, rEnd);
            await writeCoalesced(part);
          }
        }

        // Mark this range's data streaming finished BEFORE waiting on sibling ranges at cdOffset
        // so concurrent ranges can never deadlock.
        finishRangeToken();

        if (!signal.aborted && rEnd >= cdOffset) {
          if (zipPlan.activeRanges.size > 0) {
            const siblings = [];
            for (const active of zipPlan.activeRanges) {
              siblings.push(active.promise);
            }
            await waitForSiblingRanges(siblings, res, signal);
          }
          if (!signal.aborted) {
            await populatePlanCrcs(plan, signal);
          }
          if (!signal.aborted) {
            const footer = buildCentralDirectoryBuffer(plan);
            const part = sliceForRange(footer, cdOffset, rStart, rEnd);
            await writeCoalesced(part);
          }
        }

        if (!signal.aborted) {
          await flushCoalesced();
          res.end();
        }
        return;
      } finally {
        finishRangeToken();
      }
    }

    // Sliding-window parallel prefetch for <=4MB files plus lookahead head read for >4MB files
    const storedPrefetch = createStoredZipPrefetcher({
      startIdx: 0,
      plan,
      signal,
      shouldPrefetch: (candidate) =>
        candidate.sizeNum > 0 && candidate.sizeNum <= STORED_PREFETCH_MAX_BYTES,
    });
    const largeHeadPrefetch = createLargeEntryHeadPrefetcher(plan, signal);

    storedPrefetch.pump();

    for (let idx = 0; idx < plan.length; idx++) {
      if (signal.aborted) break;
      const item = plan[idx];
      const lfh = buildLocalFileHeader(item);
      await writeCoalesced(lfh);

      let crc = 0;
      if (storedPrefetch.has(idx)) {
        const prefetched = await storedPrefetch.take(idx);
        if (signal.aborted) break;
        crc = prefetched.crc;
        await writeCoalesced(prefetched.buf);
      } else {
        storedPrefetch.pump();
        if (item.sizeNum > 0) {
          if (item.sizeNum >= COALESCE_WRITE_BYTES) {
            await flushCoalesced();
          }
          let startOffset = 0;
          let bytesReadForEntry = 0;
          const headPrefetched = largeHeadPrefetch.has(idx)
            ? await largeHeadPrefetch.take(idx)
            : null;
          largeHeadPrefetch.pumpAfter(idx);
          if (signal.aborted) break;
          if (headPrefetched && headPrefetched.bytesRead > 0) {
            crc = headPrefetched.headCrc;
            bytesReadForEntry = headPrefetched.bytesRead;
            startOffset = headPrefetched.bytesRead;
            await writeCoalesced(headPrefetched.headBuf);
          }
          if (!signal.aborted && startOffset < item.sizeNum) {
            const rs = fs.createReadStream(item.fullPath, {
              start: startOffset,
              end: item.sizeNum - 1,
              highWaterMark: ZIP_STREAM_HWM,
            });
            activeReadStream = rs;
            for await (const chunk of rs) {
              if (signal.aborted) break;
              crc = zlib.crc32(chunk, crc);
              bytesReadForEntry += chunk.length;
              await writeCoalesced(chunk);
            }
            activeReadStream = null;
          }
          if (signal.aborted) break;
          if (bytesReadForEntry !== item.sizeNum) {
            throw new Error(
              `Entry size changed during ZIP stream: ${item.fullPath}`,
            );
          }
        }
      }
      recordEntryCrc(item, crc >>> 0);
      const dd = buildDataDescriptor(item);
      await writeCoalesced(dd);
    }

    if (!signal.aborted) {
      const footer = buildCentralDirectoryBuffer(plan);
      await writeCoalesced(footer);
      await flushCoalesced();
      res.end();
    }
  } finally {
    releaseCoalesced();
    res.off('close', onAbort);
    if (activeReadStream) {
      try {
        activeReadStream.destroy();
      } catch {}
    }
    if (typeof largeHeadPrefetch !== 'undefined') {
      await largeHeadPrefetch.dispose().catch(() => {});
    }
  }
}

/**
 * Prepares a <= 8MB entry in parallel across libuv worker threads using selective DEFLATE.
 * Automatically falls back to Method 0 (Stored) if incompressible or if compression does not shrink it.
 */
async function preparePrefetchEntry(entry, offsetGuess = 0n, signal = null) {
  if (signal?.aborted) return null;
  const cleanName = String(entry.archiveName || 'file').replace(/^\/+/, '');
  const nameBuf = Buffer.from(cleanName, 'utf8');
  const dos = toDosTimeDate(entry.mtimeMs);
  let rawBuf = await fs.promises.readFile(entry.fullPath);
  if (signal?.aborted) {
    rawBuf = null;
    return null;
  }
  const crc = zlib.crc32(rawBuf) >>> 0;
  const sizeNum = rawBuf.length;
  let method = 0;
  let payload = rawBuf;

  if (sizeNum > 0 && isCompressiblePath(entry.fullPath)) {
    const deflated = await deflateRawAsync(rawBuf, { level: DEFLATE_LEVEL });
    if (signal?.aborted) {
      rawBuf = null;
      return null;
    }
    if (deflated.length < sizeNum) {
      method = 8;
      payload = deflated;
      rawBuf = null;
    }
  }

  return {
    fullPath: entry.fullPath,
    nameBuf,
    dos,
    sizeNum,
    size: BigInt(sizeNum),
    compSizeNum: payload.length,
    compSize: BigInt(payload.length),
    method,
    crc,
    hasDescriptor: false,
    needZip64: BigInt(sizeNum) >= 0xffffffffn || offsetGuess >= 0xffffffffn,
    payload,
  };
}

/**
 * Streams a selective lossless DEFLATE ZIP archive using multi-core libuv worker prefetching
 * for small/medium files and streaming deflate for giant (>8MB) compressible files.
 */
async function streamCompressedZipResponse(entries, req, res, options = {}) {
  const bandwidthLimiter =
    options && options.bandwidthLimiter ? options.bandwidthLimiter : null;
  if (!HAS_NATIVE_CRC32) {
    throw new Error('zlib.crc32 unavailable on this Node runtime');
  }

  res.socket?.setNoDelay?.(true);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const signal = { aborted: false };
  const abortController = new AbortController();
  let activeStreams = [];
  // Launch sliding prefetch window of small/medium files across CPU cores, bounded by entry count and bytes
  const prefetchPromises = new Map();
  let nextPrefetchIdx = 0;
  let queuedBytes = 0;

  const clearPrefetchState = () => {
    prefetchPromises.clear();
    queuedBytes = 0;
  };

  const onAbort = () => {
    signal.aborted = true;
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    clearPrefetchState();
    for (const s of activeStreams) {
      try {
        s.destroy();
      } catch {}
    }
    activeStreams = [];
  };
  res.on('close', onAbort);

  const plan = [];
  let cursorOffset = 0n;

  // Coalesce thousands of small headers/entries into 1MB HTTP socket writes to avoid per-file framing overhead
  const {
    write: writeCoalesced,
    flush: flushCoalesced,
    release: releaseCoalesced,
  } = createCoalescedWriter(
    res,
    signal,
    bandwidthLimiter,
    abortController.signal,
  );

  const pumpPrefetch = () => {
    while (
      prefetchPromises.size < PREFETCH_CONCURRENCY &&
      nextPrefetchIdx < entries.length &&
      !signal.aborted
    ) {
      const entry = entries[nextPrefetchIdx];
      const sz = Math.max(0, Number(entry.size) || 0);
      if (sz <= 0 || sz > PREFETCH_ENTRY_MAX_BYTES) {
        nextPrefetchIdx++;
        continue;
      }
      if (
        queuedBytes + sz > COMPRESSED_PREFETCH_MAX_TOTAL_BYTES &&
        prefetchPromises.size > 0
      ) {
        break;
      }
      const idx = nextPrefetchIdx++;
      queuedBytes += sz;
      const p = preparePrefetchEntry(entry, cursorOffset, signal);
      p.catch(() => {}); // handled when awaited in order
      prefetchPromises.set(idx, { promise: p, bytes: sz });
    }
  };

  try {
    pumpPrefetch();

    for (let idx = 0; idx < entries.length; idx++) {
      if (signal.aborted) break;
      const entry = entries[idx];
      const sizeNum = Math.max(0, Number(entry.size) || 0);

      if (prefetchPromises.has(idx)) {
        const slot = prefetchPromises.get(idx);
        prefetchPromises.delete(idx);
        let prepared;
        let failed = false;
        try {
          prepared = await slot.promise;
        } catch (err) {
          failed = true;
          throw err;
        } finally {
          queuedBytes = Math.max(0, queuedBytes - slot.bytes);
          if (!failed && !signal.aborted) {
            pumpPrefetch();
          }
        }
        if (signal.aborted || !prepared) break;

        prepared.offset = cursorOffset;
        prepared.needZip64 =
          prepared.size >= 0xffffffffn || prepared.offset >= 0xffffffffn;
        const lfh = buildLocalFileHeader(prepared);
        await writeCoalesced(lfh);
        cursorOffset += BigInt(lfh.length);
        await writeCoalesced(prepared.payload);
        cursorOffset += prepared.compSize;
        prepared.payload = null; // Free memory immediately
        prepared.endOffset = cursorOffset;
        plan.push(prepared);
        continue;
      }

      if (nextPrefetchIdx <= idx) {
        nextPrefetchIdx = idx + 1;
      }
      pumpPrefetch();
      const cleanName = String(entry.archiveName || 'file').replace(/^\/+/, '');
      const nameBuf = Buffer.from(cleanName, 'utf8');
      const dos = toDosTimeDate(entry.mtimeMs);
      const size = BigInt(sizeNum);

      if (sizeNum === 0) {
        const item = {
          fullPath: entry.fullPath,
          nameBuf,
          dos,
          sizeNum: 0,
          size: 0n,
          compSizeNum: 0,
          compSize: 0n,
          method: 0,
          crc: 0,
          hasDescriptor: false,
          offset: cursorOffset,
          needZip64: cursorOffset >= 0xffffffffn,
        };
        const lfh = buildLocalFileHeader(item);
        await writeCoalesced(lfh);
        cursorOffset += BigInt(lfh.length);
        item.endOffset = cursorOffset;
        plan.push(item);
        continue;
      }

      const useDeflate = isCompressiblePath(entry.fullPath);
      const needZip64 = size >= 0xffffff00n || cursorOffset >= 0xffffffffn;
      const item = {
        fullPath: entry.fullPath,
        nameBuf,
        dos,
        sizeNum,
        size,
        compSizeNum: 0,
        compSize: 0n,
        method: useDeflate ? 8 : 0,
        crc: 0,
        hasDescriptor: true,
        offset: cursorOffset,
        needZip64,
      };

      const lfh = buildLocalFileHeader(item);
      await writeCoalesced(lfh);
      await flushCoalesced();
      cursorOffset += BigInt(lfh.length);

      let crc = 0;
      let compBytes = 0n;
      const rs = fs.createReadStream(entry.fullPath, {
        start: 0,
        end: sizeNum - 1,
        highWaterMark: useDeflate ? 2 * 1024 * 1024 : ZIP_STREAM_HWM,
      });

      if (useDeflate) {
        const deflater = zlib.createDeflateRaw({
          level: DEFLATE_LEVEL,
          chunkSize: 1024 * 1024,
        });
        activeStreams = [rs, deflater];
        rs.on('data', (rawChunk) => {
          crc = zlib.crc32(rawChunk, crc);
        });
        rs.on('error', (err) => deflater.destroy(err));
        rs.pipe(deflater);

        for await (const compChunk of deflater) {
          if (signal.aborted) break;
          compBytes += BigInt(compChunk.length);
          await writeWithBackpressure(res, compChunk, signal);
        }
      } else {
        activeStreams = [rs];
        for await (const chunk of rs) {
          if (signal.aborted) break;
          crc = zlib.crc32(chunk, crc);
          compBytes += BigInt(chunk.length);
          await writeWithBackpressure(res, chunk, signal);
        }
      }

      activeStreams = [];
      if (signal.aborted) break;

      item.crc = crc >>> 0;
      item.compSize = compBytes;
      item.compSizeNum = Number(compBytes);
      cursorOffset += compBytes;

      const dd = buildDataDescriptor(item);
      await writeCoalesced(dd);
      cursorOffset += BigInt(dd.length);
      item.endOffset = cursorOffset;
      plan.push(item);
    }

    if (!signal.aborted) {
      const footer = buildCentralDirectoryBuffer(plan);
      await writeCoalesced(footer);
      await flushCoalesced();
      res.end();
    }
  } finally {
    signal.aborted = true;
    releaseCoalesced();
    res.off('close', onAbort);
    clearPrefetchState();
    for (const s of activeStreams) {
      try {
        s.destroy();
      } catch {}
    }
    activeStreams = [];
  }
}

module.exports = {
  HAS_NATIVE_CRC32,
  isCompressiblePath,
  collectArchiveEntriesAsync,
  buildStoredZipPlan,
  crc32Combine,
  computeEntryCrcAsync,
  streamStoredZipResponse,
  streamCompressedZipResponse,
};
