import type { TraversedFile } from '../../src/utils/folderUpload';

export type Payload = {
  name: string; size: number; count: number;
  chunks: () => AsyncGenerator<Uint8Array>;
};

export function safeName(name: string) {
  const clean = name.normalize('NFC').replace(/[\u0000-\u001f\u007f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim().replace(/[. ]+$/, '');
  if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) return '_' + clean;
  return clean;
}

const crcTable = Uint32Array.from({length:256}, (_, i) => {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

async function* read(file: File) {
  for (let position = 0; position < file.size; position += 512 * 1024) {
    yield new Uint8Array(await file.slice(position, position + 512 * 1024).arrayBuffer());
  }
}

// A folder or multi-selection travels as one streaming, uncompressed ZIP. File data
// is read once. Only paths and central directory records are kept on the sender.
const ZIP32_MAX = 0xffffffff;
type Member = { file: File; path: Uint8Array; offset: number; wide: boolean };
function record(length: number, signature: number) {
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  const u16 = (p: number, n: number) => view.setUint16(p, n, true);
  const u32 = (p: number, n: number) => view.setUint32(p, n, true);
  const u64 = (p: number, n: number) => view.setBigUint64(p, BigInt(n), true);
  u32(0, signature);
  return {bytes,u16,u32,u64};
}

function header(entry: Member, crc?: number) {
  const {file, path, offset, wide} = entry;
  const date = new Date(file.lastModified);
  const central = crc !== undefined;
  const start = central ? 46 : 30;
  const shift = central ? 2 : 0;
  const extra = wide ? (central ? 28 : 20) : 0;
  const {bytes,u16,u32,u64} = record(start + path.length + extra, central ? 0x02014b50 : 0x04034b50);
  if (central) u16(4,45);
  u16(4 + shift, wide ? 45 : 20);
  u16(6 + shift, 0x808); // UTF-8 names, data descriptors
  u16(10 + shift, date.getHours()<<11 | date.getMinutes()<<5 | date.getSeconds()>>1);
  u16(12 + shift, Math.max(0,Math.min(127,date.getFullYear()-1980))<<9 | (date.getMonth()+1)<<5 | date.getDate());
  u32(14 + shift, crc ?? 0);
  for (const pos of [18,22]) u32(pos+shift, wide ? ZIP32_MAX : central ? file.size : 0);
  u16(26 + shift, path.length);
  u16(28 + shift, extra);
  if (central) u32(42, wide ? ZIP32_MAX : offset);
  bytes.set(path, start);
  if (wide) {
    const p = start + path.length;
    u16(p,1);
    u16(p+2,extra-4);
    u64(p+4,file.size);
    u64(p+12,file.size);
    if (central) u64(p+20,offset);
  }
  return bytes;
}

function* endRecords(count: number, offset: number, size: number, wide: boolean) {
  if (wide) {
    const z = record(56,0x06064b50);
    z.u64(4,44);
    z.u16(12,45);
    z.u16(14,45);
    z.u64(24,count);
    z.u64(32,count);
    z.u64(40,size);
    z.u64(48,offset);
    yield z.bytes;
    const locator = record(20,0x07064b50);
    locator.u64(8,offset+size);
    locator.u32(16,1);
    yield locator.bytes;
  }
  const end = record(22,0x06054b50);
  end.u16(8,Math.min(count,65535));
  end.u16(10,Math.min(count,65535));
  end.u32(12,Math.min(size,ZIP32_MAX));
  end.u32(16,Math.min(offset,ZIP32_MAX));
  yield end.bytes;
}

export function prepare(files: TraversedFile[]): Payload {
  const count = files.length;
  if (!count) throw Error('This selection has no files.');
  const firstPath = files[0].relativePath;
  if (count === 1 && !firstPath.includes('/')) {
    const {file} = files[0];
    return {name:safeName(file.name), size:file.size, count, chunks:() => read(file)};
  }

  const names = new Set<string>();
  const utf8 = new TextEncoder();
  let directoryOffset = 0, directorySize = 0;
  const entries = files.map(({file,relativePath}) => {
    const parts = relativePath.split('/').map(safeName);
    const base = parts.join('/');
    let name = base;
    for (let n = 2; names.has(name.toLowerCase()); n++) {
      name = base.replace(/(\.[^./]+)?$/, ' (' + n + ')$1');
    }
    names.add(name.toLowerCase());
    const path = utf8.encode(name);
    if (path.length > 65535) throw Error('One of the file paths is too long.');
    const offset = directoryOffset;
    const wide = offset >= ZIP32_MAX || file.size >= ZIP32_MAX;
    directoryOffset += 30 + path.length + file.size + (wide ? 20 + 24 : 16);
    directorySize += 46 + path.length + (wide ? 28 : 0);
    return {file,path,offset,wide};
  });
  const wide = count >= 65535 || directoryOffset >= ZIP32_MAX || directorySize >= ZIP32_MAX;
  const size = directoryOffset + directorySize + (wide ? 98 : 22);
  const root = firstPath.split('/')[0];
  const name = files.every(f => f.relativePath.startsWith(root + '/')) ? safeName(root) + '.zip' : 'AirBridge files.zip';

  async function* chunks() {
    const directory: Uint8Array[] = [];
    for (const entry of entries) {
      yield header(entry);
      let crc = ZIP32_MAX;
      for await (const chunk of read(entry.file)) {
        for (let i = 0; i < chunk.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ chunk[i]) & 255];
        yield chunk;
      }
      crc = (crc ^ ZIP32_MAX) >>> 0;
      const desc = record(entry.wide ? 24 : 16,0x08074b50);
      desc.u32(4,crc);
      const writeSize = entry.wide ? desc.u64 : desc.u32;
      writeSize(8,entry.file.size);
      writeSize(entry.wide ? 16 : 12,entry.file.size);
      yield desc.bytes;
      directory.push(header(entry,crc));
    }
    yield* directory;
    yield* endRecords(count,directoryOffset,directorySize,wide);
  }
  return {name,size,count,chunks};
}
