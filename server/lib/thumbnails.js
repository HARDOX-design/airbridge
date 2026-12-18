const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const EXIF_HEADER_READ_BYTES = 64 * 1024; // Only read the initial 64 KB header
const MAX_EXIF_THUMB_BYTES = 64 * 1024;
const MIN_THUMB_BYTES = 64;
const MAX_OS_THUMB_BYTES = 256 * 1024;
const MAX_IFD_ENTRIES = 512;
const MAX_IFD_CHAIN_STEPS = 4;

const DEFAULT_THUMBNAIL_WIDTH = 300;
const MIN_THUMBNAIL_WIDTH = 64;
const MAX_THUMBNAIL_WIDTH = 640;

const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_OS_RESIZE_CONCURRENCY = 2;
const DEFAULT_OS_RESIZE_TIMEOUT_MS = 5000;

const JPEG_EXTS = new Set(['.jpg', '.jpeg']);
const THUMBNAIL_RASTER_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.heic',
  '.heif',
  '.bmp',
  '.tif',
  '.tiff',
]);

// Windows PresentationCore / WIC resizer script; receives paths via positional $args after '--'
const WINDOWS_WIC_PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$offset = if ($args.Count -gt 0 -and $args[0] -eq "--") { 1 } else { 0 }',
  '$src = $args[$offset]',
  '$dst = $args[$offset + 1]',
  '$maxDim = [int]$args[$offset + 2]',
  'Add-Type -AssemblyName PresentationCore',
  '$uri = New-Object System.Uri($src)',
  '$decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create($uri, [System.Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile, [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)',
  '$frame = $decoder.Frames[0]',
  '$w = $frame.PixelWidth; $h = $frame.PixelHeight',
  'if ($w -le 0 -or $h -le 0) { exit 1 }',
  '$scale = [Math]::Min(1.0, $maxDim / [double][Math]::Max($w, $h))',
  '$bitmap = if ($scale -lt 1.0) { New-Object System.Windows.Media.Imaging.TransformedBitmap($frame, (New-Object System.Windows.Media.ScaleTransform($scale, $scale))) } else { $frame }',
  '$encoder = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder',
  '$encoder.QualityLevel = 75',
  '$encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))',
  '$fs = [System.IO.File]::Open($dst, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)',
  'try { $encoder.Save($fs) } finally { $fs.Dispose() }',
].join('; ');

function normalizeThumbnailWidth(rawWidth) {
  const parsed = Number.parseInt(String(rawWidth ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_THUMBNAIL_WIDTH;
  }
  return Math.max(MIN_THUMBNAIL_WIDTH, Math.min(MAX_THUMBNAIL_WIDTH, parsed));
}

function isSupportedThumbnailExtension(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return THUMBNAIL_RASTER_EXTS.has(ext);
}

function readUInt16(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readUInt32(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function readTiffScalarValue(buf, entryOffset, littleEndian) {
  const type = readUInt16(buf, entryOffset + 2, littleEndian);
  const count = readUInt32(buf, entryOffset + 4, littleEndian);
  if (count !== 1) return null;
  if (type === 4) {
    // LONG (uint32)
    return readUInt32(buf, entryOffset + 8, littleEndian);
  }
  if (type === 3) {
    // SHORT (uint16 stored in first 2 bytes of value/offset field)
    return readUInt16(buf, entryOffset + 8, littleEndian);
  }
  return null;
}

function hasValidJpegMarkers(thumb) {
  if (!Buffer.isBuffer(thumb) || thumb.length < MIN_THUMB_BYTES) {
    return false;
  }
  if (thumb[0] !== 0xff || thumb[1] !== 0xd8) {
    return false;
  }
  // Verify an EOI (0xFF 0xD9) marker exists after SOI
  for (let i = thumb.length - 2; i >= 2; i--) {
    if (thumb[i] === 0xff && thumb[i + 1] === 0xd9) {
      return true;
    }
  }
  return false;
}

function parseExifTiffForThumbnail(buf, tiffStart, tiffLen) {
  if (tiffLen < 8) return null;

  const b0 = buf[tiffStart];
  const b1 = buf[tiffStart + 1];
  let littleEndian;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true; // 'II'
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false; // 'MM'
  } else {
    return null;
  }

  const magic = readUInt16(buf, tiffStart + 2, littleEndian);
  if (magic !== 42) return null;

  const ifd0Offset = readUInt32(buf, tiffStart + 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiffLen) return null;

  const visitedIfds = new Set();
  let currentIfdOffset = ifd0Offset;

  for (let step = 0; step < MAX_IFD_CHAIN_STEPS; step++) {
    if (
      currentIfdOffset < 8 ||
      currentIfdOffset + 2 > tiffLen ||
      visitedIfds.has(currentIfdOffset)
    ) {
      return null;
    }
    visitedIfds.add(currentIfdOffset);

    const numEntries = readUInt16(buf, tiffStart + currentIfdOffset, littleEndian);
    if (numEntries > MAX_IFD_ENTRIES) return null;

    const entriesEnd = currentIfdOffset + 2 + numEntries * 12;
    if (entriesEnd > tiffLen) return null;

    // IFD0 is the primary image; embedded thumbnails live in IFD1 (step >= 1)
    if (step >= 1) {
      let thumbOffset = null;
      let thumbLength = null;

      for (let i = 0; i < numEntries; i++) {
        const entryPos = tiffStart + currentIfdOffset + 2 + i * 12;
        const tag = readUInt16(buf, entryPos, littleEndian);
        if (tag === 0x0201) {
          thumbOffset = readTiffScalarValue(buf, entryPos, littleEndian);
        } else if (tag === 0x0202) {
          thumbLength = readTiffScalarValue(buf, entryPos, littleEndian);
        }
        if (thumbOffset !== null && thumbLength !== null) {
          break;
        }
      }

      if (
        thumbOffset !== null &&
        thumbLength !== null &&
        thumbOffset >= 8 &&
        thumbLength >= MIN_THUMB_BYTES &&
        thumbLength <= MAX_EXIF_THUMB_BYTES &&
        thumbOffset <= tiffLen &&
        thumbLength <= tiffLen - thumbOffset
      ) {
        const start = tiffStart + thumbOffset;
        const slice = buf.subarray(start, start + thumbLength);
        if (hasValidJpegMarkers(slice)) {
          // Copy into a right-sized Buffer so the 64 KB header buffer is not retained
          return Buffer.from(slice);
        }
      }
    }

    if (entriesEnd + 4 > tiffLen) return null;
    const nextIfdOffset = readUInt32(buf, tiffStart + entriesEnd, littleEndian);
    if (nextIfdOffset === 0) return null;
    currentIfdOffset = nextIfdOffset;
  }

  return null;
}

/**
 * Pure-JavaScript EXIF APP1 thumbnail extractor operating on a JPEG header buffer.
 * Guards against malformed offsets, circular IFD pointers, and oversized lengths.
 */
function extractExifThumbnailFromBuffer(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 24) {
      return null;
    }
    // Must start with JPEG SOI (0xFF 0xD8)
    if (buf[0] !== 0xff || buf[1] !== 0xd8) {
      return null;
    }

    const len = Math.min(buf.length, EXIF_HEADER_READ_BYTES);
    let offset = 2;

    while (offset < len) {
      // Advance to next marker prefix 0xFF
      if (buf[offset] !== 0xff) {
        return null;
      }
      // Skip fill 0xFF bytes
      while (offset < len && buf[offset] === 0xff) {
        offset++;
      }
      if (offset >= len) {
        return null;
      }

      const marker = buf[offset];
      offset++;

      // End of image (0xD9) or Start of Scan (0xDA) ends header metadata
      if (marker === 0xd9 || marker === 0xda) {
        return null;
      }
      // Standalone markers without length field (RST0..RST7, TEM, SOI)
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
        continue;
      }

      if (offset + 2 > len) {
        return null;
      }
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) {
        return null;
      }

      const segDataStart = offset + 2;
      const segDataEnd = offset + segLen;
      if (segDataStart > len) {
        return null;
      }
      const availEnd = Math.min(segDataEnd, len);

      // APP1 (0xE1) with "Exif\0\0" header
      if (
        marker === 0xe1 &&
        availEnd - segDataStart >= 14 &&
        buf[segDataStart] === 0x45 && // 'E'
        buf[segDataStart + 1] === 0x78 && // 'x'
        buf[segDataStart + 2] === 0x69 && // 'i'
        buf[segDataStart + 3] === 0x66 && // 'f'
        buf[segDataStart + 4] === 0x00 &&
        buf[segDataStart + 5] === 0x00
      ) {
        const tiffStart = segDataStart + 6;
        const tiffLen = availEnd - tiffStart;
        const thumb = parseExifTiffForThumbnail(buf, tiffStart, tiffLen);
        if (thumb) {
          return thumb;
        }
      }

      if (segDataEnd <= offset) {
        return null;
      }
      offset = segDataEnd;
    }

    return null;
  } catch {
    return null;
  }
}

async function extractExifThumbnailFromFile(filePath, { vaultRoot = null } = {}) {
  const safePath = path.resolve(String(filePath || ''));
  if (vaultRoot) {
    const safeRoot = path.resolve(String(vaultRoot));
    if (!safePath.startsWith(safeRoot + path.sep)) {
      return null;
    }
  }
  const ext = path.extname(safePath).toLowerCase();
  if (!JPEG_EXTS.has(ext)) {
    return null;
  }

  let fh;
  try {
    fh = await fs.promises.open(safePath, 'r');
    const headerBuf = Buffer.allocUnsafe(EXIF_HEADER_READ_BYTES);
    const { bytesRead } = await fh.read(headerBuf, 0, EXIF_HEADER_READ_BYTES, 0);
    if (bytesRead < 24) {
      return null;
    }
    return extractExifThumbnailFromBuffer(headerBuf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function createConcurrencyLimiter(maxConcurrency) {
  const limit = Math.max(1, Number(maxConcurrency) || DEFAULT_OS_RESIZE_CONCURRENCY);
  let active = 0;
  const queue = [];

  return function runLimited(fn) {
    return new Promise((resolve, reject) => {
      const execute = async () => {
        active++;
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        } finally {
          active--;
          if (queue.length > 0) {
            const next = queue.shift();
            next();
          }
        }
      };

      if (active < limit) {
        execute();
      } else {
        queue.push(execute);
      }
    });
  };
}

function createThumbnailService({
  isMac = process.platform === 'darwin',
  isWindows = process.platform === 'win32',
  maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  maxBytes = DEFAULT_CACHE_MAX_BYTES,
  maxConcurrency = DEFAULT_OS_RESIZE_CONCURRENCY,
  timeoutMs = DEFAULT_OS_RESIZE_TIMEOUT_MS,
  execFileImpl = execFile,
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  let cachedBytes = 0;
  const runOsLimited = createConcurrencyLimiter(maxConcurrency);

  function getCached(key) {
    if (!cache.has(key)) return undefined;
    const entry = cache.get(key);
    // Refresh LRU position
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function setCached(key, entry) {
    const entryBytes = entry && entry.buffer ? entry.buffer.length : 0;
    if (entryBytes > maxBytes) {
      return;
    }
    if (cache.has(key)) {
      const prev = cache.get(key);
      cachedBytes -= prev && prev.buffer ? prev.buffer.length : 0;
      cache.delete(key);
    }
    cache.set(key, entry);
    cachedBytes += entryBytes;

    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cachedBytes -= oldest && oldest.buffer ? oldest.buffer.length : 0;
      cache.delete(oldestKey);
    }
  }

  function runExecFile(cmd, args) {
    return new Promise((resolve, reject) => {
      execFileImpl(
        cmd,
        args,
        { timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  async function generateOsThumbnail(safePath, width) {
    if (!isMac && !isWindows) {
      return null;
    }

    return runOsLimited(async () => {
      const tmpName = `airbridge-thumb-${crypto.randomBytes(8).toString('hex')}.jpg`;
      const tmpOut = path.join(os.tmpdir(), tmpName);
      try {
        if (isMac) {
          await runExecFile('sips', [
            '-Z',
            String(width),
            '-s',
            'format',
            'jpeg',
            '-s',
            'formatOptions',
            '75',
            '--out',
            tmpOut,
            '--',
            safePath,
          ]);
        } else if (isWindows) {
          await runExecFile('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            WINDOWS_WIC_PS_SCRIPT,
            '--',
            safePath,
            tmpOut,
            String(width),
          ]);
        }

        const outBuf = await fs.promises.readFile(tmpOut);
        if (
          outBuf.length >= MIN_THUMB_BYTES &&
          outBuf.length <= MAX_OS_THUMB_BYTES &&
          hasValidJpegMarkers(outBuf)
        ) {
          return outBuf;
        }
        return null;
      } catch {
        return null;
      } finally {
        await fs.promises.unlink(tmpOut).catch(() => {});
      }
    });
  }

  async function getThumbnail({ filePath, vaultRoot = null, stat, width: rawWidth }) {
    const safePath = path.resolve(String(filePath || ''));
    if (vaultRoot) {
      const safeRoot = path.resolve(String(vaultRoot));
      if (!safePath.startsWith(safeRoot + path.sep)) {
        return null;
      }
    }
    if (!isSupportedThumbnailExtension(safePath)) {
      return null;
    }

    const width = normalizeThumbnailWidth(rawWidth);
    const mtimeMs = Number(stat?.mtimeMs) || 0;
    const size = Number(stat?.size) || 0;
    const cacheKey = `${safePath}|${mtimeMs}|${size}|${width}`;

    const cached = getCached(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    if (inflight.has(cacheKey)) {
      return inflight.get(cacheKey);
    }

    const workPromise = (async () => {
      try {
        // 1. Try pure-JS EXIF APP1 thumbnail extraction (JPEG only, reads first 64 KB)
        const exifBuf = await extractExifThumbnailFromFile(safePath, { vaultRoot });
        if (exifBuf) {
          const result = { buffer: exifBuf, contentType: 'image/jpeg', source: 'exif' };
          setCached(cacheKey, result);
          return result;
        }

        // 2. Fall back to OS-native resizer where available (macOS sips / Windows WIC)
        const osBuf = await generateOsThumbnail(safePath, width);
        if (osBuf) {
          const result = { buffer: osBuf, contentType: 'image/jpeg', source: 'os' };
          setCached(cacheKey, result);
          return result;
        }

        // Cache negative result for this (path, mtimeMs, size, width) tuple
        setCached(cacheKey, null);
        return null;
      } finally {
        inflight.delete(cacheKey);
      }
    })();

    inflight.set(cacheKey, workPromise);
    return workPromise;
  }

  function clearCache() {
    cache.clear();
    cachedBytes = 0;
  }

  function getCacheStats() {
    return {
      entries: cache.size,
      bytes: cachedBytes,
    };
  }

  return {
    getThumbnail,
    clearCache,
    getCacheStats,
  };
}

module.exports = {
  EXIF_HEADER_READ_BYTES,
  MAX_EXIF_THUMB_BYTES,
  DEFAULT_THUMBNAIL_WIDTH,
  normalizeThumbnailWidth,
  isSupportedThumbnailExtension,
  extractExifThumbnailFromBuffer,
  extractExifThumbnailFromFile,
  createThumbnailService,
};
