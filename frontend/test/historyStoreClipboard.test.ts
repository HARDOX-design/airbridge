import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { ClipboardItem } from '../src/hooks/useWebSocket';
import {
  CLIPBOARD_HISTORY_LIMIT,
  HISTORY_DB_VERSION,
  deleteClipboardItems,
  hydrateHistory,
  putClipboardItem,
  replaceCachedClipboard,
  resetHistoryDBForTesting,
} from '../src/utils/historyStore.ts';

interface MockStore {
  keyPath: string;
  indexes: Map<string, string>;
  records: Map<string, Record<string, unknown>>;
}

interface MockIndexedDBOptions {
  initialVersion?: number;
  initialStores?: Array<{
    name: string;
    keyPath: string;
    indexes: Array<{ name: string; keyPath: string }>;
    records?: Array<object>;
  }>;
  omitIndexNames?: boolean;
}

function createSparseMockIndexedDB(options: MockIndexedDBOptions = {}) {
  let openedVersion = options.initialVersion ?? 0;
  const stores = new Map<string, MockStore>();

  for (const seed of options.initialStores ?? []) {
    const records = new Map<string, Record<string, unknown>>();
    for (const rec of seed.records ?? []) {
      const recordObj = rec as Record<string, unknown>;
      records.set(String(recordObj[seed.keyPath]), structuredClone(recordObj));
    }
    const indexes = new Map<string, string>();
    for (const idx of seed.indexes) {
      indexes.set(idx.name, idx.keyPath);
    }
    stores.set(seed.name, { keyPath: seed.keyPath, indexes, records });
  }

  const stats = {
    storeGetAllCalls: new Map<string, number>(),
    indexCountCalls: new Map<string, number>(),
    indexOpenKeyCursorCalls: new Map<string, number>(),
    storeOpenCursorCalls: new Map<string, number>(),
    transactionCalls: new Map<string, number>(),
  };

  const bump = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const makeRequest = <T>(getResult: () => T) => {
    const req: Record<string, unknown> & {
      result: T | undefined;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error?: unknown;
    } = { result: undefined, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = getResult();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const getIndexedEntries = (entry: MockStore, indexName: string) => {
    const keyPath = entry.indexes.get(indexName);
    if (!keyPath) {
      throw new Error(`Missing index: ${indexName}`);
    }
    const entries: Array<{ key: number; primaryKey: string; value: Record<string, unknown> }> = [];
    for (const value of entry.records.values()) {
      const indexVal = value[keyPath];
      // Simulate IndexedDB sparse index behavior: only valid finite numeric keys are indexed
      if (typeof indexVal === 'number' && Number.isFinite(indexVal)) {
        entries.push({
          key: indexVal,
          primaryKey: String(value[entry.keyPath]),
          value,
        });
      }
    }
    entries.sort((a, b) => a.key - b.key || a.primaryKey.localeCompare(b.primaryKey));
    return entries;
  };

  const makeStoreHandle = (storeName: string) => {
    const entry = stores.get(storeName);
    if (!entry) throw new Error(`Missing store: ${storeName}`);

    const handle: Record<string, unknown> = {
      createIndex(name: string, keyPath: string) {
        entry.indexes.set(name, keyPath);
        return {};
      },
      put(val: Record<string, unknown>) {
        const key = String(val[entry.keyPath]);
        entry.records.set(key, structuredClone(val));
        return makeRequest(() => key);
      },
      delete(key: string) {
        entry.records.delete(String(key));
        return makeRequest(() => undefined);
      },
      clear() {
        entry.records.clear();
        return makeRequest(() => undefined);
      },
      count() {
        return makeRequest(() => entry.records.size);
      },
      getAll() {
        bump(stats.storeGetAllCalls, storeName);
        return makeRequest(() => Array.from(entry.records.values()).map((v) => structuredClone(v)));
      },
      openCursor() {
        bump(stats.storeOpenCursorCalls, storeName);
        const keys = Array.from(entry.records.keys());
        let cursorIdx = 0;
        const req: {
          result: unknown;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
        } = { result: undefined, onsuccess: null, onerror: null };

        const emitNext = () => {
          queueMicrotask(() => {
            if (cursorIdx >= keys.length) {
              req.result = null;
              req.onsuccess?.();
              return;
            }
            const primaryKey = keys[cursorIdx];
            cursorIdx += 1;
            const currentVal = entry.records.get(primaryKey);
            if (!currentVal) {
              emitNext();
              return;
            }
            req.result = {
              primaryKey,
              value: structuredClone(currentVal),
              update(nextVal: Record<string, unknown>) {
                const nextKey = String(nextVal[entry.keyPath]);
                entry.records.set(nextKey, structuredClone(nextVal));
                return makeRequest(() => nextKey);
              },
              delete() {
                entry.records.delete(primaryKey);
                return makeRequest(() => undefined);
              },
              continue() {
                emitNext();
              },
            };
            req.onsuccess?.();
          });
        };
        emitNext();
        return req;
      },
      index(indexName: string) {
        if (!entry.indexes.has(indexName)) {
          throw new Error(`Missing index: ${indexName}`);
        }
        const statKey = `${storeName}.${indexName}`;
        return {
          count() {
            bump(stats.indexCountCalls, statKey);
            return makeRequest(() => getIndexedEntries(entry, indexName).length);
          },
          getAll() {
            return makeRequest(() =>
              getIndexedEntries(entry, indexName).map((e) => structuredClone(e.value))
            );
          },
          openKeyCursor() {
            bump(stats.indexOpenKeyCursorCalls, statKey);
            const sortedKeys = getIndexedEntries(entry, indexName).map((e) => e.primaryKey);
            let cursorIdx = 0;
            const req: {
              result: unknown;
              onsuccess: (() => void) | null;
              onerror: (() => void) | null;
            } = { result: undefined, onsuccess: null, onerror: null };

            const emitNext = () => {
              queueMicrotask(() => {
                if (cursorIdx >= sortedKeys.length) {
                  req.result = null;
                  req.onsuccess?.();
                  return;
                }
                const primaryKey = sortedKeys[cursorIdx];
                cursorIdx += 1;
                req.result = {
                  primaryKey,
                  continue() {
                    emitNext();
                  },
                };
                req.onsuccess?.();
              });
            };
            emitNext();
            return req;
          },
        };
      },
    };

    if (!options.omitIndexNames) {
      handle.indexNames = {
        contains(name: string) {
          return entry.indexes.has(name);
        },
      };
    }

    return handle;
  };

  const db = {
    objectStoreNames: {
      contains(name: string) {
        return stores.has(name);
      },
    },
    createObjectStore(name: string, opts: { keyPath: string }) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts.keyPath, indexes: new Map(), records: new Map() });
      }
      return makeStoreHandle(name);
    },
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const n of names) {
        if (!stores.has(n)) throw new Error(`Missing store in tx: ${n}`);
        bump(stats.transactionCalls, n);
      }
      const tx: {
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        objectStore: (name: string) => Record<string, unknown>;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          return makeStoreHandle(name);
        },
      };
      setTimeout(() => {
        tx.oncomplete?.();
      }, 0);
      return tx;
    },
    close() {},
  };

  const fakeIndexedDB = {
    open(_name: string, version?: number) {
      const req: {
        result: typeof db;
        transaction: { objectStore: (name: string) => Record<string, unknown> } | null;
        onupgradeneeded: ((event: { oldVersion: number; newVersion: number }) => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onblocked: (() => void) | null;
      } = {
        result: db,
        transaction: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        const targetVersion = version ?? 1;
        if (targetVersion > openedVersion) {
          const oldVersion = openedVersion;
          openedVersion = targetVersion;
          req.transaction = {
            objectStore(name: string) {
              return makeStoreHandle(name);
            },
          };
          req.onupgradeneeded?.({ oldVersion, newVersion: targetVersion });
          // Allow upgrade cursor microtasks to finish before firing onsuccess
          setTimeout(() => {
            req.transaction = null;
            req.onsuccess?.();
          }, 0);
        } else {
          req.onsuccess?.();
        }
      });
      return req;
    },
  };

  return {
    fakeIndexedDB,
    getOpenedVersion: () => openedVersion,
    hasIndex: (storeName: string, indexName: string) =>
      stores.get(storeName)?.indexes.has(indexName) ?? false,
    getStoreRecords: (name: string) => Array.from(stores.get(name)?.records.values() ?? []),
    getRecordById: (storeName: string, id: string) => stores.get(storeName)?.records.get(id),
    getStoreGetAllCalls: (storeName: string) => stats.storeGetAllCalls.get(storeName) ?? 0,
    getIndexCountCalls: (storeName: string, indexName: string) =>
      stats.indexCountCalls.get(`${storeName}.${indexName}`) ?? 0,
    getIndexOpenKeyCursorCalls: (storeName: string, indexName: string) =>
      stats.indexOpenKeyCursorCalls.get(`${storeName}.${indexName}`) ?? 0,
    getStoreOpenCursorCalls: (storeName: string) => stats.storeOpenCursorCalls.get(storeName) ?? 0,
    getTransactionCalls: (storeName: string) => stats.transactionCalls.get(storeName) ?? 0,
    resetStats: () => {
      stats.storeGetAllCalls.clear();
      stats.indexCountCalls.clear();
      stats.indexOpenKeyCursorCalls.clear();
      stats.storeOpenCursorCalls.clear();
      stats.transactionCalls.clear();
    },
  };
}

function makeClip(overrides: Partial<ClipboardItem> & { id: string; timestamp: number }): ClipboardItem {
  return {
    kind: 'text',
    text: `clip-${overrides.id}`,
    from: 'MacBook',
    isUrl: false,
    isPhone: false,
    ...overrides,
  };
}

describe('historyStore clipboard sparse unpinnedTimestamp index', () => {
  const originalIndexedDB = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;

  afterEach(() => {
    resetHistoryDBForTesting();
    if (originalIndexedDB === undefined) {
      delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
    } else {
      (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    }
  });

  it('migrates v3 clipboard store to v4 by creating unpinnedTimestamp index and backfilling rows', async () => {
    assert.equal(HISTORY_DB_VERSION, 4);

    const mock = createSparseMockIndexedDB({
      initialVersion: 3,
      initialStores: [
        { name: 'chat', keyPath: 'id', indexes: [{ name: 'timestamp', keyPath: 'timestamp' }] },
        {
          name: 'clipboard',
          keyPath: 'id',
          indexes: [{ name: 'timestamp', keyPath: 'timestamp' }],
          records: [
            {
              ...makeClip({ id: 'pinned-1', timestamp: 100, pinned: true, pinnedAt: 500 }),
              unpinnedTimestamp: 100, // stale value that migration must remove
            },
            makeClip({ id: 'unpinned-1', timestamp: 200 }),
            {
              ...makeClip({ id: 'unpinned-nan', timestamp: Number.NaN }),
            },
          ],
        },
        { name: 'devices', keyPath: 'id', indexes: [{ name: 'connectedAt', keyPath: 'connectedAt' }] },
        { name: 'peerPreferences', keyPath: 'deviceId', indexes: [{ name: 'lastSeenAt', keyPath: 'lastSeenAt' }] },
        {
          name: 'dm_outbox',
          keyPath: 'id',
          indexes: [
            { name: 'timestamp', keyPath: 'timestamp' },
            { name: 'targetId', keyPath: 'targetId' },
          ],
        },
      ],
    });

    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const hydrated = await hydrateHistory();

    assert.equal(mock.getOpenedVersion(), 4);
    assert.equal(mock.hasIndex('clipboard', 'unpinnedTimestamp'), true);
    assert.equal(mock.getStoreOpenCursorCalls('clipboard'), 1);

    // Pinned row must not have unpinnedTimestamp
    const pinnedStored = mock.getRecordById('clipboard', 'pinned-1');
    assert.ok(pinnedStored);
    assert.equal(Object.prototype.hasOwnProperty.call(pinnedStored, 'unpinnedTimestamp'), false);

    // Unpinned rows must have finite numeric unpinnedTimestamp
    const unpinnedStored = mock.getRecordById('clipboard', 'unpinned-1');
    assert.equal(unpinnedStored?.unpinnedTimestamp, 200);

    const nanStored = mock.getRecordById('clipboard', 'unpinned-nan');
    assert.equal(nanStored?.unpinnedTimestamp, 0);

    // Hydrated items must strip unpinnedTimestamp
    for (const item of hydrated.clipboardItems) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'unpinnedTimestamp'), false);
    }
  });

  it('prunes unpinned clips beyond CLIPBOARD_HISTORY_LIMIT using sparse index with zero store.getAll() calls', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    // Seed 60 pinned items (exceeds CLIPBOARD_HISTORY_LIMIT on its own) and CLIPBOARD_HISTORY_LIMIT (50) unpinned items
    const pinnedClips = Array.from({ length: 60 }, (_, i) =>
      makeClip({ id: `pin-${i}`, timestamp: 1000 + i, pinned: true, pinnedAt: 5000 + i })
    );
    const initialUnpinned = Array.from({ length: CLIPBOARD_HISTORY_LIMIT }, (_, i) =>
      makeClip({ id: `unpin-${i}`, timestamp: 2000 + i })
    );
    await replaceCachedClipboard([...pinnedClips, ...initialUnpinned]);

    mock.resetStats();

    // Write 3 more unpinned items one by one via putClipboardItem
    for (let i = 0; i < 3; i += 1) {
      await putClipboardItem(
        makeClip({ id: `unpin-extra-${i}`, timestamp: 3000 + i })
      );
    }

    assert.equal(mock.getStoreGetAllCalls('clipboard'), 0);
    assert.equal(mock.getIndexCountCalls('clipboard', 'unpinnedTimestamp'), 3);
    assert.equal(mock.getIndexOpenKeyCursorCalls('clipboard', 'unpinnedTimestamp'), 3);

    const allStored = mock.getStoreRecords('clipboard');
    const storedPinned = allStored.filter((r) => r.pinned === true);
    const storedUnpinned = allStored.filter((r) => r.pinned !== true);

    assert.equal(storedPinned.length, 60);
    assert.equal(storedUnpinned.length, CLIPBOARD_HISTORY_LIMIT);

    // Oldest 3 unpinned items (unpin-0, unpin-1, unpin-2) must be evicted
    assert.equal(mock.getRecordById('clipboard', 'unpin-0'), undefined);
    assert.equal(mock.getRecordById('clipboard', 'unpin-1'), undefined);
    assert.equal(mock.getRecordById('clipboard', 'unpin-2'), undefined);
    assert.ok(mock.getRecordById('clipboard', 'unpin-3'));
    assert.ok(mock.getRecordById('clipboard', 'unpin-extra-2'));
  });

  it('skips openKeyCursor when unpinned count is at or below limit', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putClipboardItem(makeClip({ id: 'first', timestamp: 100 }));
    mock.resetStats();

    await putClipboardItem(makeClip({ id: 'second', timestamp: 200 }));

    assert.equal(mock.getStoreGetAllCalls('clipboard'), 0);
    assert.equal(mock.getIndexCountCalls('clipboard', 'unpinnedTimestamp'), 1);
    assert.equal(mock.getIndexOpenKeyCursorCalls('clipboard', 'unpinnedTimestamp'), 0);
  });

  it('preserves pinned items on pin toggle and restores unpinnedTimestamp when unpinned', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const clip = makeClip({ id: 'toggle-clip', timestamp: 10 });
    await putClipboardItem(clip);
    assert.equal(mock.getRecordById('clipboard', 'toggle-clip')?.unpinnedTimestamp, 10);

    // Pin the item -> unpinnedTimestamp must be removed
    await putClipboardItem({ ...clip, pinned: true, pinnedAt: 999 });
    const afterPin = mock.getRecordById('clipboard', 'toggle-clip');
    assert.ok(afterPin);
    assert.equal(Object.prototype.hasOwnProperty.call(afterPin, 'unpinnedTimestamp'), false);

    // Fill store with CLIPBOARD_HISTORY_LIMIT newer unpinned items -> pinned item must survive
    const newerUnpinned = Array.from({ length: CLIPBOARD_HISTORY_LIMIT }, (_, i) =>
      makeClip({ id: `newer-${i}`, timestamp: 1000 + i })
    );
    for (const item of newerUnpinned) {
      await putClipboardItem(item);
    }
    assert.ok(mock.getRecordById('clipboard', 'toggle-clip'));

    // Unpin the oldest item -> unpinnedTimestamp (10) is written back, so pruning evicts it immediately
    mock.resetStats();
    await putClipboardItem({ ...clip, pinned: false, pinnedAt: undefined });
    assert.equal(mock.getStoreGetAllCalls('clipboard'), 0);
    assert.equal(mock.getRecordById('clipboard', 'toggle-clip'), undefined);
    assert.equal(mock.getStoreRecords('clipboard').length, CLIPBOARD_HISTORY_LIMIT);
  });

  it('normalizes records in replaceCachedClipboard and strips unpinnedTimestamp on hydrateHistory', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await replaceCachedClipboard([
      makeClip({ id: 'p1', timestamp: 100, pinned: true, pinnedAt: 500 }),
      makeClip({ id: 'u1', timestamp: 200 }),
    ]);

    assert.equal(
      Object.prototype.hasOwnProperty.call(mock.getRecordById('clipboard', 'p1'), 'unpinnedTimestamp'),
      false
    );
    assert.equal(mock.getRecordById('clipboard', 'u1')?.unpinnedTimestamp, 200);

    const hydrated = await hydrateHistory();
    assert.equal(hydrated.clipboardItems.length, 2);
    for (const item of hydrated.clipboardItems) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'unpinnedTimestamp'), false);
    }
  });

  it('normalizes legacy localStorage clipboard records during migrateLegacyStorageIfNeeded', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;

    const storage = new Map<string, string>([
      [
        'airbridge_clipboard_history',
        JSON.stringify([
          makeClip({ id: 'legacy-pin', timestamp: 100, pinned: true, pinnedAt: 500 }),
          makeClip({ id: 'legacy-unpin', timestamp: 250 }),
        ]),
      ],
    ]);
    const originalLocalStorage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => {
        storage.delete(key);
      },
    };

    try {
      resetHistoryDBForTesting();
      const hydrated = await hydrateHistory();

      assert.equal(storage.has('airbridge_clipboard_history'), false);
      assert.equal(
        Object.prototype.hasOwnProperty.call(mock.getRecordById('clipboard', 'legacy-pin'), 'unpinnedTimestamp'),
        false
      );
      assert.equal(mock.getRecordById('clipboard', 'legacy-unpin')?.unpinnedTimestamp, 250);
      assert.equal(hydrated.clipboardItems.length, 2);
      for (const item of hydrated.clipboardItems) {
        assert.equal(Object.prototype.hasOwnProperty.call(item, 'unpinnedTimestamp'), false);
      }
    } finally {
      if (originalLocalStorage === undefined) {
        delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
      } else {
        (globalThis as unknown as { localStorage?: unknown }).localStorage = originalLocalStorage;
      }
    }
  });

  it('falls back to store.getAll() pruning only when unpinnedTimestamp index is absent', async () => {
    const mock = createSparseMockIndexedDB({ omitIndexNames: true });
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const items = Array.from({ length: CLIPBOARD_HISTORY_LIMIT + 2 }, (_, i) =>
      makeClip({ id: `fallback-${i}`, timestamp: 100 + i })
    );
    await replaceCachedClipboard(items);

    mock.resetStats();
    await putClipboardItem(makeClip({ id: 'fallback-extra', timestamp: 9999 }));

    assert.equal(mock.getStoreGetAllCalls('clipboard'), 1);
    assert.equal(mock.getStoreRecords('clipboard').length, CLIPBOARD_HISTORY_LIMIT);
    assert.ok(mock.getRecordById('clipboard', 'fallback-extra'));
  });

  it('deletes multiple clipboard items in a single IndexedDB transaction via deleteClipboardItems', async () => {
    const mock = createSparseMockIndexedDB();
    (globalThis as unknown as { indexedDB: unknown }).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const items = Array.from({ length: 10 }, (_, i) =>
      makeClip({ id: `batch-${i}`, timestamp: 1000 + i })
    );
    await replaceCachedClipboard(items);

    mock.resetStats();
    await deleteClipboardItems(['batch-1', 'batch-3', 'batch-5', 'batch-7', 'batch-3']);

    assert.equal(mock.getTransactionCalls('clipboard'), 1);
    const remainingIds = mock
      .getStoreRecords('clipboard')
      .map((r) => String(r.id))
      .sort();
    assert.deepEqual(remainingIds, [
      'batch-0',
      'batch-2',
      'batch-4',
      'batch-6',
      'batch-8',
      'batch-9',
    ]);
  });
});
