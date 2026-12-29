import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateUniqueRelativePath,
  splitFileNameForCollision,
  StoreZipBuilder,
  updateCrc32,
} from '../src/utils/storeZip.ts';

interface ParsedZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

async function parseStoreZipBlob(blob: Blob): Promise<ParsedZipEntry[]> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder();

  // Locate EOCD signature at end of buffer
  const eocdOffset = buf.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'Missing EOCD signature');
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  const entries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, `Missing central dir signature at entry ${i}`);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(buf.subarray(cursor + 46, cursor + 46 + nameLen));

    assert.equal(view.getUint32(localOffset, true), 0x04034b50, `Missing local file header for ${name}`);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + compressedSize);

    entries.push({
      name,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      data,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

describe('StoreZipBuilder', () => {
  it('writes valid store-mode ZIP archives preserving nested paths, UTF-8 names, and CRC-32', async () => {
    const zip = new StoreZipBuilder();
    const enc = new TextEncoder();

    zip.addChunks('project/a/index.ts', [enc.encode('export const a = 1;\n')]);
    zip.addChunks('project/b/index.ts', [enc.encode('export const b = '), enc.encode('2;\n')]);
    zip.addChunks('project/docs/日本語-notes.txt', [enc.encode('こんにちは')]);
    zip.addChunks('project/empty.txt', []);

    assert.equal(zip.entryCount, 4);
    const blob = zip.buildBlob();
    assert.equal(blob.type, 'application/zip');

    const entries = await parseStoreZipBlob(blob);
    assert.equal(entries.length, 4);

    const dec = new TextDecoder();
    assert.equal(entries[0].name, 'project/a/index.ts');
    assert.equal(entries[0].method, 0);
    assert.equal(entries[0].flags & 0x0800, 0x0800);
    assert.equal(dec.decode(entries[0].data), 'export const a = 1;\n');
    assert.equal(entries[0].crc32, updateCrc32(0, entries[0].data));

    assert.equal(entries[1].name, 'project/b/index.ts');
    assert.equal(dec.decode(entries[1].data), 'export const b = 2;\n');
    assert.equal(entries[1].crc32, updateCrc32(0, entries[1].data));

    assert.equal(entries[2].name, 'project/docs/日本語-notes.txt');
    assert.equal(dec.decode(entries[2].data), 'こんにちは');

    assert.equal(entries[3].name, 'project/empty.txt');
    assert.equal(entries[3].uncompressedSize, 0);
    assert.equal(entries[3].crc32, 0);
  });

  it('sanitizes traversal payloads and auto-numbers duplicate entries in the same directory', async () => {
    const zip = new StoreZipBuilder();
    const enc = new TextEncoder();

    const first = zip.addChunks('C:\\..\\evil.txt', [enc.encode('one')]);
    const second = zip.addChunks('a/../../b.txt', [enc.encode('two')]);
    const dup1 = zip.addChunks('folder/photo.jpg', [enc.encode('p1')]);
    const dup2 = zip.addChunks('folder/photo.jpg', [enc.encode('p2')]);
    const dup3 = zip.addChunks('folder/PHOTO.JPG', [enc.encode('p3')]);

    assert.equal(first.entryPath, 'evil.txt');
    assert.equal(second.entryPath, 'a/b.txt');
    assert.equal(dup1.entryPath, 'folder/photo.jpg');
    assert.equal(dup2.entryPath, 'folder/photo (1).jpg');
    assert.equal(dup3.entryPath, 'folder/PHOTO (2).JPG');

    const entries = await parseStoreZipBlob(zip.buildBlob());
    assert.deepEqual(
      entries.map((e) => e.name),
      ['evil.txt', 'a/b.txt', 'folder/photo.jpg', 'folder/photo (1).jpg', 'folder/PHOTO (2).JPG']
    );
  });

  it('handles extensionless and dotfile collision splitting cleanly', () => {
    assert.deepEqual(splitFileNameForCollision('Makefile'), { stem: 'Makefile', ext: '' });
    assert.deepEqual(splitFileNameForCollision('.env'), { stem: '.env', ext: '' });
    assert.deepEqual(splitFileNameForCollision('report.v2.pdf'), { stem: 'report.v2', ext: '.pdf' });

    const used = new Set<string>();
    assert.equal(allocateUniqueRelativePath('Makefile', used), 'Makefile');
    assert.equal(allocateUniqueRelativePath('Makefile', used), 'Makefile (1)');
  });
});
