import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeRelativePathHeader,
  DirectDropBatchSaver,
  formatArchiveFilename,
  type DirectoryHandleLike,
  type FileHandleLike,
} from '../src/utils/directDropSaver.ts';

class MemoryDirectoryHandle implements DirectoryHandleLike {
  readonly name: string;
  readonly dirs = new Map<string, MemoryDirectoryHandle>();
  readonly files = new Map<string, Uint8Array>();

  constructor(name: string) {
    this.name = name;
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike> {
    let child = this.dirs.get(name);
    if (!child) {
      if (!options?.create) {
        const err = new Error('Not found');
        err.name = 'NotFoundError';
        throw err;
      }
      child = new MemoryDirectoryHandle(name);
      this.dirs.set(name, child);
    }
    return child;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    if (!this.files.has(name)) {
      if (!options?.create) {
        const err = new Error('Not found');
        err.name = 'NotFoundError';
        throw err;
      }
      this.files.set(name, new Uint8Array(0));
    }
    const store = this.files;
    return {
      name,
      createWritable: async () => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data) => {
            if (data instanceof Uint8Array) {
              chunks.push(new Uint8Array(data));
            } else if (ArrayBuffer.isView(data)) {
              chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            } else if (data instanceof ArrayBuffer) {
              chunks.push(new Uint8Array(data));
            } else if (data instanceof Blob) {
              chunks.push(new Uint8Array(await data.arrayBuffer()));
            } else {
              chunks.push(new TextEncoder().encode(String(data)));
            }
          },
          close: async () => {
            const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            store.set(name, merged);
          },
          abort: async () => {
            store.delete(name);
          },
        };
      },
    };
  }

  collectPaths(prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    const dec = new TextDecoder();
    for (const [fname, bytes] of this.files.entries()) {
      const full = prefix ? `${prefix}/${fname}` : fname;
      out[full] = dec.decode(bytes);
    }
    for (const [dname, child] of this.dirs.entries()) {
      Object.assign(out, child.collectPaths(prefix ? `${prefix}/${dname}` : dname));
    }
    return out;
  }
}

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
}

describe('DirectDropBatchSaver', () => {
  it('recreates nested directories and auto-numbers collisions in directory mode for both chunks and streams', async () => {
    const root = new MemoryDirectoryHandle('Downloads');
    // Pre-existing file on disk that must not be overwritten
    const preSub = (await root.getDirectoryHandle('project', { create: true })) as MemoryDirectoryHandle;
    preSub.files.set('readme.md', new TextEncoder().encode('existing-on-disk'));

    const downloads: { filename: string; size: number }[] = [];
    const saver = new DirectDropBatchSaver({
      mode: 'directory',
      rootDir: root,
      folderName: 'project',
      expectedFileCount: 4,
      triggerDownload: (blob, filename) => downloads.push({ filename, size: blob.size }),
    });

    const r1 = await saver.saveChunks('project/a/index.ts', [new TextEncoder().encode('a-content')]);
    const r2 = await saver.saveStream('project/b/index.ts', makeStream(['b-', 'content']));
    const r3 = await saver.saveChunks('project/readme.md', [new TextEncoder().encode('new-readme')]);
    const r4 = await saver.saveChunks('../project/../../readme.md', [new TextEncoder().encode('second-readme')]);

    assert.equal(r1.savedPath, 'project/a/index.ts');
    assert.equal(r2.savedPath, 'project/b/index.ts');
    assert.equal(r3.savedPath, 'project/readme (1).md');
    assert.equal(r4.savedPath, 'project/readme (2).md');

    const fin = saver.finalize();
    assert.equal(fin.downloadedZip, false);
    assert.equal(downloads.length, 0);

    assert.deepEqual(root.collectPaths(), {
      'project/readme.md': 'existing-on-disk',
      'project/readme (1).md': 'new-readme',
      'project/readme (2).md': 'second-readme',
      'project/a/index.ts': 'a-content',
      'project/b/index.ts': 'b-content',
    });
  });

  it('bundles files into one ZIP archive in zip mode and triggers download on finalize', async () => {
    const downloads: { filename: string; blob: Blob }[] = [];
    const saver = new DirectDropBatchSaver({
      mode: 'zip',
      folderName: 'design-kit',
      expectedFileCount: 2,
      triggerDownload: (blob, filename) => downloads.push({ filename, blob }),
    });

    await saver.saveChunks('design-kit/a/icon.svg', [new TextEncoder().encode('<svg>a</svg>')]);
    await saver.saveStream('design-kit/b/icon.svg', makeStream(['<svg>', 'b</svg>']));

    assert.equal(downloads.length, 0);
    assert.equal(saver.hasPendingZipEntries(), true);

    const fin = saver.finalize();
    assert.equal(fin.downloadedZip, true);
    assert.equal(fin.archiveName, 'design-kit.zip');
    assert.equal(fin.entryCount, 2);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'design-kit.zip');
    assert.equal(downloads[0].blob.type, 'application/zip');
    assert.ok(downloads[0].blob.size > 0);
  });

  it('enforces the ZIP memory safety threshold by flushing and switching to direct downloads', async () => {
    const downloads: { filename: string; type: string; size: number }[] = [];
    let fallbackNotified = 0;

    const saver = new DirectDropBatchSaver({
      mode: 'zip',
      folderName: 'huge-batch',
      expectedFileCount: 2,
      zipMemoryLimitBytes: 16,
      triggerDownload: (blob, filename) =>
        downloads.push({ filename, type: blob.type, size: blob.size }),
      onZipMemoryFallback: () => {
        fallbackNotified += 1;
      },
    });

    await saver.saveChunks('huge-batch/small.txt', [new Uint8Array(10)]);
    assert.equal(saver.currentMode, 'zip');
    assert.equal(downloads.length, 0);

    // Exceeds 16-byte threshold -> flushes partial ZIP and saves big.bin directly
    await saver.saveChunks('huge-batch/big.bin', [new Uint8Array(12)], 'application/octet-stream');
    assert.equal(saver.currentMode, 'direct');
    assert.equal(fallbackNotified, 1);
    assert.equal(downloads.length, 2);
    assert.equal(downloads[0].filename, 'huge-batch.zip');
    assert.equal(downloads[0].type, 'application/zip');
    assert.equal(downloads[1].filename, 'big.bin');
    assert.equal(downloads[1].size, 12);
  });

  it('decodes percent-encoded relative path headers and formats archive filenames safely', () => {
    assert.equal(decodeRelativePathHeader('project/src/index.ts'), 'project/src/index.ts');
    assert.equal(
      decodeRelativePathHeader('project/%E6%97%A5%E6%9C%AC%E8%AA%9E.txt'),
      'project/日本語.txt'
    );
    assert.equal(decodeRelativePathHeader('%E0%A4%A'), '%E0%A4%A');
    assert.equal(formatArchiveFilename('design-kit', 4), 'design-kit.zip');
    assert.equal(formatArchiveFilename(null, 3), 'AirBridge-3-files.zip');
    assert.equal(formatArchiveFilename('../evil/folder', 2), 'folder.zip');
  });

  it('aborts writable and skips savedFileCount when saveChunks fails in directory mode', async () => {
    let abortCount = 0;
    let closeCount = 0;
    const root: DirectoryHandleLike = {
      name: 'Downloads',
      getDirectoryHandle: async () => root,
      getFileHandle: async (name, options) => {
        if (!options?.create) {
          const err = new Error('Not found');
          err.name = 'NotFoundError';
          throw err;
        }
        return {
          name,
          createWritable: async () => ({
            write: async () => {
              throw new Error('disk full');
            },
            close: async () => {
              closeCount += 1;
            },
            abort: async () => {
              abortCount += 1;
            },
          }),
        };
      },
    };

    const saver = new DirectDropBatchSaver({
      mode: 'directory',
      rootDir: root,
      triggerDownload: () => {},
    });

    await assert.rejects(
      () => saver.saveChunks('broken.bin', [new Uint8Array([1, 2, 3])]),
      /disk full/
    );
    assert.equal(abortCount, 1);
    assert.equal(closeCount, 0);
    assert.equal(saver.savedFileCount, 0);
  });

  it('preserves onProgress, abort checks, reader.cancel, writable.abort, and reader.releaseLock in directory mode saveStream', async () => {
    const root = new MemoryDirectoryHandle('Downloads');
    const progressEvents: number[] = [];
    const saver = new DirectDropBatchSaver({
      mode: 'directory',
      rootDir: root,
      triggerDownload: () => {},
    });

    const stream = makeStream(['abc', 'defg']);
    const result = await saver.saveStream('logs/out.txt', stream, {
      onProgress: (n) => progressEvents.push(n),
    });

    assert.equal(result.savedPath, 'logs/out.txt');
    assert.equal(result.bytes, 7);
    assert.deepEqual(progressEvents, [3, 7]);
    assert.equal(saver.savedFileCount, 1);
    assert.equal(stream.locked, false);

    // Abort mid-stream: must cancel reader, abort writable, release lock, and not increment savedFileCount
    let streamCanceled = false;
    let writableAborted = false;
    const abortController = new AbortController();
    const failRoot: DirectoryHandleLike = {
      name: 'Downloads',
      getDirectoryHandle: async () => failRoot,
      getFileHandle: async (name, options) => {
        if (!options?.create) {
          const err = new Error('Not found');
          err.name = 'NotFoundError';
          throw err;
        }
        return {
          name,
          createWritable: async () => ({
            write: async () => {
              abortController.abort();
            },
            close: async () => {},
            abort: async () => {
              writableAborted = true;
            },
          }),
        };
      },
    };

    const abortSaver = new DirectDropBatchSaver({
      mode: 'directory',
      rootDir: failRoot,
      triggerDownload: () => {},
    });

    const abortingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
      cancel() {
        streamCanceled = true;
      },
    });

    const abortProgress: number[] = [];
    await assert.rejects(
      () =>
        abortSaver.saveStream('partial.bin', abortingStream, {
          signal: abortController.signal,
          onProgress: (n) => abortProgress.push(n),
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    assert.deepEqual(abortProgress, [2]);
    assert.equal(streamCanceled, true);
    assert.equal(writableAborted, true);
    assert.equal(abortingStream.locked, false);
    assert.equal(abortSaver.savedFileCount, 0);
  });

  it('appends partial chunks and streams across resume and commits verified bytes in directory and zip modes', async () => {
    // Directory mode with keepExistingData support
    const writtenBuffers = new Map<string, Uint8Array>();
    const dirRoot: DirectoryHandleLike = {
      name: 'Downloads',
      getDirectoryHandle: async () => dirRoot,
      getFileHandle: async (name, options) => {
        if (!options?.create && !writtenBuffers.has(name)) {
          const err = new Error('Not found');
          err.name = 'NotFoundError';
          throw err;
        }
        return {
          name,
          createWritable: async (opts) => {
            let buf = opts?.keepExistingData
              ? (writtenBuffers.get(name) ?? new Uint8Array(0))
              : new Uint8Array(0);
            return {
              write: async (data) => {
                const incoming =
                  data instanceof Uint8Array
                    ? data
                    : data instanceof ArrayBuffer
                      ? new Uint8Array(data)
                      : new Uint8Array(await (data as Blob).arrayBuffer());
                const next = new Uint8Array(buf.byteLength + incoming.byteLength);
                next.set(buf, 0);
                next.set(incoming, buf.byteLength);
                buf = next;
                writtenBuffers.set(name, buf);
              },
              close: async () => {},
              abort: async () => {},
            };
          },
        };
      },
    };

    const saver = new DirectDropBatchSaver({
      mode: 'directory',
      rootDir: dirRoot,
      triggerDownload: () => {},
    });

    // Write first part
    const off1 = await saver.appendPartialChunk('video.mp4', new TextEncoder().encode('hello-'), 'video/mp4');
    assert.equal(off1, 6);
    assert.equal(saver.getPartialOffset('video.mp4'), 6);

    // Resume second part via saveStream with startOffset=6
    const progress: number[] = [];
    const res = await saver.saveStream('video.mp4', makeStream(['world!']), {
      mime: 'video/mp4',
      startOffset: 6,
      expectedSize: 12,
      onProgress: (n) => progress.push(n),
    });
    assert.equal(res.bytes, 12);
    assert.deepEqual(progress, [12]);
    assert.equal(saver.savedFileCount, 1);
    assert.equal(new TextDecoder().decode(writtenBuffers.get('video.mp4')), 'hello-world!');
    assert.equal(saver.getPartialOffset('video.mp4'), 0);

    // Abort partial file cleans up offset
    await saver.appendPartialChunk('temp.bin', new Uint8Array([1, 2, 3]));
    assert.equal(saver.getPartialOffset('temp.bin'), 3);
    await saver.abortPartialFile('temp.bin');
    assert.equal(saver.getPartialOffset('temp.bin'), 0);
  });

  it('handles abort, reader.cancel error suppression, empty chunks, and lock release in appendPartialStream', async () => {
    const saver = new DirectDropBatchSaver({
      mode: 'direct',
      triggerDownload: () => {},
    });

    const initialOffset = await saver.appendPartialChunk('resume.bin', new Uint8Array([1, 2, 3]));
    assert.equal(initialOffset, 3);

    let streamCanceled = false;
    const abortController = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.enqueue(new Uint8Array([6, 7]));
        controller.close();
      },
      cancel() {
        streamCanceled = true;
        return Promise.reject(new Error('cancel failed'));
      },
    });

    const progress: number[] = [];
    await assert.rejects(
      () =>
        saver.appendPartialStream('resume.bin', stream, {
          signal: abortController.signal,
          onProgress: (n) => {
            progress.push(n);
            abortController.abort();
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    assert.deepEqual(progress, [5]);
    assert.equal(streamCanceled, true);
    assert.equal(stream.locked, false);
    assert.equal(saver.savedFileCount, 0);
    assert.equal(saver.getPartialOffset('resume.bin'), 5);
  });

  it('handles empty chunks, abort, reader.cancel error suppression, and lock release in saveStream fallback branch', async () => {
    const downloads: { filename: string; size: number }[] = [];
    const saver = new DirectDropBatchSaver({
      mode: 'zip',
      folderName: 'bundle',
      triggerDownload: (blob, filename) => downloads.push({ filename, size: blob.size }),
    });

    const progress: number[] = [];
    const normalStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new TextEncoder().encode('abc'));
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new TextEncoder().encode('defg'));
        controller.close();
      },
    });

    const saved = await saver.saveStream('bundle/note.txt', normalStream, {
      onProgress: (n) => progress.push(n),
    });
    assert.equal(saved.bytes, 7);
    assert.deepEqual(progress, [3, 7]);
    assert.equal(normalStream.locked, false);
    assert.equal(saver.savedFileCount, 1);

    let streamCanceled = false;
    const abortController = new AbortController();
    const abortingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
      cancel() {
        streamCanceled = true;
        return Promise.reject(new Error('cancel failed'));
      },
    });

    const abortProgress: number[] = [];
    await assert.rejects(
      () =>
        saver.saveStream('bundle/aborted.bin', abortingStream, {
          signal: abortController.signal,
          onProgress: (n) => {
            abortProgress.push(n);
            abortController.abort();
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    assert.deepEqual(abortProgress, [2]);
    assert.equal(streamCanceled, true);
    assert.equal(abortingStream.locked, false);
    assert.equal(saver.savedFileCount, 1);
    assert.equal(downloads.length, 0);
  });
});
