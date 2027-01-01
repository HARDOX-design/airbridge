import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeSha256Hex,
  DirectDropStagingStore,
  verifyTransferIntegrity,
  type DirectStagingOpfsDirLike,
  type DirectStagingStorageLike,
} from '../src/utils/directDropStaging.ts';

function createMockOpfsStorage(): {
  storage: DirectStagingStorageLike;
  files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();

  const stageDir: DirectStagingOpfsDirLike = {
    getDirectoryHandle: async () => stageDir,
    getFileHandle: async (name) => ({
      createWritable: async (opts) => {
        let data = opts?.keepExistingData ? (files.get(name) ?? new Uint8Array(0)) : new Uint8Array(0);
        return {
          write: async (input) => {
            const payload =
              input instanceof Uint8Array
                ? input
                : input instanceof ArrayBuffer
                  ? new Uint8Array(input)
                  : input.data;
            const pos =
              !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer)
                ? input.position
                : data.byteLength;
            const nextLen = Math.max(data.byteLength, pos + payload.byteLength);
            const next = new Uint8Array(nextLen);
            next.set(data, 0);
            next.set(payload, pos);
            data = next;
            files.set(name, data);
          },
          close: async () => {},
          abort: async () => {},
        };
      },
      getFile: async () => {
        const bytes = files.get(name) ?? new Uint8Array(0);
        return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer]);
      },
    }),
    removeEntry: async (name) => {
      files.delete(name);
    },
    keys: async function* () {
      for (const k of files.keys()) {
        yield k;
      }
    },
  };

  return {
    storage: {
      getDirectory: async () => stageDir,
      estimate: async () => ({ quota: 512 * 1024 * 1024, usage: 0 }),
    },
    files,
  };
}

describe('directDropStaging', () => {
  it('stages chunks in OPFS across pause/resume, verifies integrity, and cleans up on clear', async () => {
    const { storage, files } = createMockOpfsStorage();
    const store = new DirectDropStagingStore({ storage, indexedDBFactory: null });

    const part1 = new TextEncoder().encode('hello-resumable-');
    const part2 = new TextEncoder().encode('airbridge-payload');
    const full = new Uint8Array(part1.byteLength + part2.byteLength);
    full.set(part1, 0);
    full.set(part2, part1.byteLength);

    const cp1 = await store.begin({
      key: 'tx_opfs_1',
      name: 'hello.txt',
      size: full.byteLength,
      mime: 'text/plain',
    });
    assert.equal(cp1.backend, 'opfs');
    assert.equal(cp1.receivedBytes, 0);

    const off1 = await store.appendChunk('tx_opfs_1', part1);
    assert.equal(off1, part1.byteLength);

    // Resume without reset preserves existing OPFS bytes
    const cp2 = await store.begin({
      key: 'tx_opfs_1',
      name: 'hello.txt',
      size: full.byteLength,
      mime: 'text/plain',
      reset: false,
    });
    assert.equal(cp2.receivedBytes, part1.byteLength);

    const off2 = await store.appendChunk('tx_opfs_1', part2);
    assert.equal(off2, full.byteLength);

    const expectedHash = await computeSha256Hex(full);
    const verified = await store.verifyAndReadBlob('tx_opfs_1', full.byteLength, expectedHash);
    assert.equal(verified.integrity.valid, true);
    assert.equal(await verified.blob.text(), 'hello-resumable-airbridge-payload');

    await store.clear('tx_opfs_1');
    assert.equal(store.getCheckpoint('tx_opfs_1'), null);
    assert.equal(files.size, 0);
  });

  it('falls back cleanly to memory and notifies onStorageUnavailable when quota/OPFS fails', async () => {
    const reasons: string[] = [];
    const failingStorage: DirectStagingStorageLike = {
      getDirectory: async () => {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      },
    };
    const store = new DirectDropStagingStore({
      storage: failingStorage,
      indexedDBFactory: null,
      onStorageUnavailable: (r) => reasons.push(r),
    });

    const cp = await store.begin({
      key: 'tx_quota_1',
      name: 'big.bin',
      size: 10,
      mime: 'application/octet-stream',
    });
    assert.equal(cp.backend, 'memory');
    assert.equal(reasons.length, 1);

    await store.appendChunk('tx_quota_1', new Uint8Array([1, 2, 3, 4, 5]));
    const blob = await store.readBlob('tx_quota_1');
    assert.equal(blob.size, 5);
  });

  it('prunes expired staging entries after TTL', async () => {
    let clock = 1_000_000;
    const { storage, files } = createMockOpfsStorage();
    const store = new DirectDropStagingStore({
      storage,
      indexedDBFactory: null,
      ttlMs: 60_000,
      now: () => clock,
    });

    await store.begin({
      key: 'tx_stale',
      name: 'stale.bin',
      size: 100,
      mime: 'application/octet-stream',
    });
    await store.appendChunk('tx_stale', new Uint8Array([1, 2, 3, 4]));
    assert.equal(files.size, 1);

    clock += 61_000;
    const pruned = await store.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(store.getCheckpoint('tx_stale'), null);
    assert.equal(files.size, 0);
  });

  it('detects byte length and SHA-256 mismatches in verifyTransferIntegrity', async () => {
    const data = new TextEncoder().encode('integrity-check-bytes');
    const hash = await computeSha256Hex(data);
    assert.ok(hash && hash.length === 64);

    const okRes = await verifyTransferIntegrity(data, data.byteLength, hash);
    assert.equal(okRes.valid, true);

    const badLen = await verifyTransferIntegrity(data, data.byteLength + 1, hash);
    assert.equal(badLen.valid, false);
    assert.match(badLen.error ?? '', /expected \d+ bytes/i);

    const badHash = await verifyTransferIntegrity(data, data.byteLength, '0'.repeat(64));
    assert.equal(badHash.valid, false);
    assert.match(badHash.error ?? '', /hash|sha-256/i);
  });

  it('reports persistent capacity accurately based on storage headroom and backend availability', async () => {
    const { storage } = createMockOpfsStorage();
    const okStore = new DirectDropStagingStore({ storage, indexedDBFactory: null });
    assert.equal(await okStore.hasPersistentCapacity(1024 * 1024), true);

    // Remaining quota (10 MiB) < expectedBytes (1 MiB) + DIRECT_STAGING_MIN_HEADROOM_BYTES (16 MiB)
    const lowQuotaStorage: DirectStagingStorageLike = {
      getDirectory: storage.getDirectory,
      estimate: async () => ({ quota: 20 * 1024 * 1024, usage: 10 * 1024 * 1024 }),
    };
    const lowQuotaStore = new DirectDropStagingStore({
      storage: lowQuotaStorage,
      indexedDBFactory: {} as IDBFactory,
    });
    assert.equal(await lowQuotaStore.hasPersistentCapacity(1024 * 1024), false);
    const cp = await lowQuotaStore.begin({
      key: 'tx_low_quota',
      name: 'large.bin',
      size: 1024 * 1024,
      mime: 'application/octet-stream',
    });
    assert.equal(cp.backend, 'memory');

    // No OPFS and no IndexedDB -> no persistent capacity
    const noStorageStore = new DirectDropStagingStore({
      storage: null,
      indexedDBFactory: null,
    });
    assert.equal(await noStorageStore.hasPersistentCapacity(1024), false);
  });
});
