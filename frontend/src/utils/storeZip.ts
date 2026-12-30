import { sanitizeRelativeDisplayPath } from './directBatch.ts';

const FLAG_UTF8 = 0x0800;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

let crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crc32Table = table;
  return table;
}

export function updateCrc32(crc: number, chunk: Uint8Array): number {
  const table = getCrc32Table();
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = table[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { time: number; dosDate: number } {
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const year = Math.min(127, Math.max(0, date.getFullYear() - 1980));
  const dosDate =
    ((year & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { time, dosDate };
}

export function splitFileNameForCollision(fileName: string): { stem: string; ext: string } {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === fileName.length - 1) {
    return { stem: fileName, ext: '' };
  }
  return {
    stem: fileName.slice(0, dotIdx),
    ext: fileName.slice(dotIdx),
  };
}

export function allocateUniqueRelativePath(
  relativePath: string,
  usedLowerPaths: Set<string>,
  fallbackName = 'file'
): string {
  const clean = sanitizeRelativeDisplayPath(relativePath, fallbackName);
  if (!usedLowerPaths.has(clean.toLowerCase())) {
    usedLowerPaths.add(clean.toLowerCase());
    return clean;
  }
  const slashIdx = clean.lastIndexOf('/');
  const dirPrefix = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : '';
  const baseName = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const { stem, ext } = splitFileNameForCollision(baseName);
  let counter = 1;
  while (counter < 10000) {
    const candidate = `${dirPrefix}${stem} (${counter})${ext}`;
    const lower = candidate.toLowerCase();
    if (!usedLowerPaths.has(lower)) {
      usedLowerPaths.add(lower);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${dirPrefix}${stem} (${Date.now()})${ext}`;
  usedLowerPaths.add(fallback.toLowerCase());
  return fallback;
}

interface StoredZipRecord {
  nameBytes: Uint8Array;
  crc32: number;
  size: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
}

const textEncoder = new TextEncoder();

/**
 * Lightweight zero-dependency store-mode (uncompressed, method 0) PKZIP builder
 * that preserves relative paths with UTF-8 filenames and collision auto-numbering.
 */
export class StoreZipBuilder {
  private parts: BlobPart[] = [];
  private records: StoredZipRecord[] = [];
  private usedLowerPaths = new Set<string>();
  private offset = 0;
  private dataBytes = 0;

  get entryCount(): number {
    return this.records.length;
  }

  get totalBytes(): number {
    return this.dataBytes;
  }

  addChunks(
    relativePath: string,
    chunks: readonly (ArrayBuffer | Uint8Array)[],
    mtime: Date = new Date()
  ): { entryPath: string; size: number } {
    const entryPath = allocateUniqueRelativePath(relativePath, this.usedLowerPaths);
    const nameBytes = textEncoder.encode(entryPath);
    const { time: dosTime, dosDate } = toDosTimeDate(mtime);

    let crc = 0;
    let size = 0;
    const normalizedChunks: Uint8Array<ArrayBuffer>[] = [];
    for (const chunk of chunks) {
      let bytes: Uint8Array<ArrayBuffer>;
      if (chunk instanceof Uint8Array) {
        if (chunk.buffer instanceof ArrayBuffer) {
          bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else {
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          bytes = copy;
        }
      } else {
        bytes = new Uint8Array(chunk);
      }
      if (bytes.byteLength > 0) {
        crc = updateCrc32(crc, bytes);
        size += bytes.byteLength;
        normalizedChunks.push(bytes);
      }
    }

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const view = new DataView(localHeader.buffer);
    view.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(4, 20, true); // version needed to extract (2.0)
    view.setUint16(6, FLAG_UTF8, true);
    view.setUint16(8, 0, true); // compression method: 0 (store)
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc >>> 0, true);
    view.setUint32(18, size >>> 0, true);
    view.setUint32(22, size >>> 0, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, 0, true); // extra field length
    localHeader.set(nameBytes, 30);

    const localHeaderOffset = this.offset;
    this.parts.push(localHeader);
    this.offset += localHeader.byteLength;

    for (const bytes of normalizedChunks) {
      this.parts.push(bytes);
      this.offset += bytes.byteLength;
    }

    this.dataBytes += size;
    this.records.push({
      nameBytes,
      crc32: crc >>> 0,
      size,
      localHeaderOffset,
      dosTime,
      dosDate,
    });

    return { entryPath, size };
  }

  buildBlob(): Blob {
    const centralParts: Uint8Array<ArrayBuffer>[] = [];
    let centralSize = 0;

    for (const rec of this.records) {
      const header = new Uint8Array(46 + rec.nameBytes.byteLength);
      const view = new DataView(header.buffer);
      view.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
      view.setUint16(4, 20, true); // version made by
      view.setUint16(6, 20, true); // version needed
      view.setUint16(8, FLAG_UTF8, true);
      view.setUint16(10, 0, true); // store method
      view.setUint16(12, rec.dosTime, true);
      view.setUint16(14, rec.dosDate, true);
      view.setUint32(16, rec.crc32 >>> 0, true);
      view.setUint32(20, rec.size >>> 0, true);
      view.setUint32(24, rec.size >>> 0, true);
      view.setUint16(28, rec.nameBytes.byteLength, true);
      view.setUint16(30, 0, true); // extra field len
      view.setUint16(32, 0, true); // comment len
      view.setUint16(34, 0, true); // disk number start
      view.setUint16(36, 0, true); // internal file attrs
      view.setUint32(38, 0, true); // external file attrs
      view.setUint32(42, rec.localHeaderOffset >>> 0, true);
      header.set(rec.nameBytes, 46);

      centralParts.push(header);
      centralSize += header.byteLength;
    }

    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, EOCD_SIG, true);
    eocdView.setUint16(4, 0, true); // disk number
    eocdView.setUint16(6, 0, true); // central dir start disk
    eocdView.setUint16(8, this.records.length, true);
    eocdView.setUint16(10, this.records.length, true);
    eocdView.setUint32(12, centralSize >>> 0, true);
    eocdView.setUint32(16, this.offset >>> 0, true);
    eocdView.setUint16(20, 0, true); // comment length

    return new Blob([...this.parts, ...centralParts, eocd], { type: 'application/zip' });
  }

  clear(): void {
    this.parts = [];
    this.records = [];
    this.usedLowerPaths.clear();
    this.offset = 0;
    this.dataBytes = 0;
  }
}
