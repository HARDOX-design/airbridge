import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_PEER_NICKNAME_LENGTH,
  PEER_PREFERENCES_LIMIT,
  getOfflineFavorites,
  indexPeerPreferences,
  normalizePeerNickname,
  resolvePeerLabel,
  sanitizePeerNickname,
  sanitizePeerPreferences,
  sortPeersWithFavorites,
  type PeerPreference,
} from '../src/utils/peerPreferences.ts';
import {
  HISTORY_DB_VERSION,
  deletePeerPreference,
  getAllPeerPreferences,
  hydrateHistory,
  putPeerPreference,
  putPeerPreferences,
  replaceCachedDevices,
  resetHistoryDBForTesting,
} from '../src/utils/historyStore.ts';
import {
  createPeerPreferenceSyncController,
} from '../src/utils/peerPreferencesSync.ts';
import { buildPeerPreferenceRecord } from '../src/hooks/usePeerPreferences.ts';

function createMockIndexedDB() {
  let openedVersion = 0;
  const stores = new Map<string, { keyPath: string; records: Map<string, any> }>();
  const stats = {
    transactions: [] as Array<{ storeNames: string[]; mode: string }>,
    countCalls: new Map<string, number>(),
    getAllCalls: new Map<string, number>(),
  };

  const bump = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const makeRequest = <T>(getResult: () => T) => {
    const req: any = { result: undefined, onsuccess: null, onerror: null };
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

  const makeStoreHandle = (storeName: string) => {
    const entry = stores.get(storeName);
    if (!entry) throw new Error(`Missing store: ${storeName}`);
    return {
      put(val: any) {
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
        bump(stats.countCalls, storeName);
        return makeRequest(() => entry.records.size);
      },
      index(indexName: string) {
        return {
          getAll() {
            bump(stats.getAllCalls, storeName);
            return makeRequest(() =>
              Array.from(entry.records.values())
                .map((v) => structuredClone(v))
                .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
            );
          },
          openKeyCursor() {
            const sortedKeys = Array.from(entry.records.values())
              .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
              .map((v) => String(v[entry.keyPath]));
            let cursorIdx = 0;
            const req: any = { result: undefined, onsuccess: null, onerror: null };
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
  };

  const db: any = {
    objectStoreNames: {
      contains(name: string) {
        return stores.has(name);
      },
    },
    createObjectStore(name: string, opts: { keyPath: string }) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts.keyPath, records: new Map() });
      }
      return {
        createIndex() {
          return {};
        },
      };
    },
    transaction(storeNames: string | string[], mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const n of names) {
        if (!stores.has(n)) throw new Error(`Missing store in tx: ${n}`);
      }
      stats.transactions.push({ storeNames: [...names], mode });
      const tx: any = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          return makeStoreHandle(name);
        },
      };
      // Wait for nested cursor/count microtasks before completing the transaction
      setTimeout(() => {
        tx.oncomplete?.();
      }, 0);
      return tx;
    },
    close() {},
  };

  const fakeIndexedDB = {
    open(_name: string, version?: number) {
      const req: any = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if ((version ?? 1) > openedVersion) {
          openedVersion = version ?? 1;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    fakeIndexedDB,
    getOpenedVersion: () => openedVersion,
    getStoreRecords: (name: string) => Array.from(stores.get(name)?.records.values() ?? []),
    getTransactions: () => stats.transactions,
    getCountCalls: (storeName: string) => stats.countCalls.get(storeName) ?? 0,
    getGetAllCalls: (storeName: string) => stats.getAllCalls.get(storeName) ?? 0,
    resetStats: () => {
      stats.transactions.length = 0;
      stats.countCalls.clear();
      stats.getAllCalls.clear();
    },
  };
}

describe('peerPreferences pure utilities', () => {
  it('sanitizes and normalizes local nicknames (control chars, 40-char cap, trim, null on empty)', () => {
    assert.equal(MAX_PEER_NICKNAME_LENGTH, 40);
    assert.equal(sanitizePeerNickname('Maya\x00 iPhone\r\n\x7f'), 'Maya iPhone');
    assert.equal(sanitizePeerNickname('A'.repeat(65)), 'A'.repeat(40));
    assert.equal(normalizePeerNickname('  Maya iPhone  '), 'Maya iPhone');
    assert.equal(normalizePeerNickname('   \t\n  '), null);
    assert.equal(normalizePeerNickname(null), null);
  });

  it('resolves local nickname ahead of roomAlias and live name while preserving rawName', () => {
    const pref: PeerPreference = {
      deviceId: 'dev_maya',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    };

    const withLocal = resolvePeerLabel(
      { id: 'dev_maya', name: 'iPhone', roomAlias: 'Shared iPhone' },
      pref
    );
    assert.deepEqual(withLocal, {
      displayName: "Maya's iPhone",
      rawName: 'iPhone',
      isOverridden: true,
      isLocalNickname: true,
    });

    const clearedLocal = resolvePeerLabel(
      { id: 'dev_maya', name: 'iPhone', roomAlias: null },
      { ...pref, nickname: null }
    );
    assert.deepEqual(clearedLocal, {
      displayName: 'iPhone',
      rawName: 'iPhone',
      isOverridden: false,
      isLocalNickname: false,
    });

    const roomAliasFallback = resolvePeerLabel(
      { id: 'dev_studio', name: 'MacBook', roomAlias: 'Studio Mac' },
      null
    );
    assert.deepEqual(roomAliasFallback, {
      displayName: 'Studio Mac',
      rawName: 'MacBook',
      isOverridden: true,
      isLocalNickname: false,
    });
  });

  it('sorts favorited peers ahead of non-favorite peers deterministically', () => {
    const prefs = indexPeerPreferences([
      {
        deviceId: 'dev_2',
        isFavorite: true,
        nickname: 'Design MacBook',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 200,
        lastSeenAt: 500,
      },
      {
        deviceId: 'dev_3',
        isFavorite: true,
        nickname: "Maya's iPhone",
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 500,
      },
    ]);

    const peers = [
      { id: 'dev_1', name: 'Android Device', isPinned: true },
      { id: 'dev_2', name: 'MacBook', isPinned: false },
      { id: 'dev_3', name: 'iPhone', isPinned: false },
      { id: 'dev_4', name: 'Windows PC', isPinned: false },
    ];

    const sorted = sortPeersWithFavorites(peers, prefs);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ['dev_3', 'dev_2', 'dev_1', 'dev_4']
    );
  });

  it('computes offline favorites and removes them when the same deviceId reconnects', () => {
    const prefs = indexPeerPreferences([
      {
        deviceId: 'dev_ipad',
        isFavorite: true,
        nickname: 'Studio iPad',
        lastKnownName: 'iPad',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 5000,
      },
      {
        deviceId: 'dev_linux',
        isFavorite: true,
        nickname: 'Home Linux PC',
        lastKnownName: 'Linux Device',
        lastKnownOs: 'Linux',
        pinnedAt: 200,
        lastSeenAt: 3000,
      },
      {
        deviceId: 'dev_nick_only',
        isFavorite: false,
        nickname: 'Visitor Phone',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 9000,
      },
    ]);

    const allOffline = getOfflineFavorites(new Set(), prefs, 'self_id');
    assert.deepEqual(
      allOffline.map((p) => p.deviceId),
      ['dev_ipad', 'dev_linux']
    );

    // Reconnecting dev_ipad moves it out of offline favorites automatically
    const afterReconnect = getOfflineFavorites(new Set(['dev_ipad']), prefs, 'self_id');
    assert.deepEqual(
      afterReconnect.map((p) => p.deviceId),
      ['dev_linux']
    );
  });

  it('drops records that are neither favorited nor nicknamed during sanitization', () => {
    const cleaned = sanitizePeerPreferences([
      {
        deviceId: 'dev_empty',
        isFavorite: false,
        nickname: '   ',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 100,
      },
      {
        deviceId: 'dev_fav',
        isFavorite: true,
        nickname: null,
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 50,
        lastSeenAt: 200,
      },
    ]);
    assert.equal(cleaned.length, 1);
    assert.equal(cleaned[0].deviceId, 'dev_fav');
  });
});

describe('historyStore IndexedDB v2 peerPreferences persistence & isolation', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    resetHistoryDBForTesting();
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  it('opens airbridge_history at version 4 and preserves peerPreferences across replaceCachedDevices()', async () => {
    assert.equal(HISTORY_DB_VERSION, 4);
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putPeerPreference({
      deviceId: 'dev_maya',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    });

    assert.equal(mock.getOpenedVersion(), 4);

    // Populate and then clear/replace cached online devices
    await replaceCachedDevices([
      {
        id: 'dev_maya',
        name: 'iPhone',
        os: 'iOS',
        ip: '192.168.1.20',
        connectedAt: 1500,
        battery: { level: 84, charging: false },
      },
    ]);
    await replaceCachedDevices([]);

    // Cached devices store is now empty, but peerPreferences must remain intact
    assert.equal(mock.getStoreRecords('devices').length, 0);
    const saved = await getAllPeerPreferences();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].deviceId, 'dev_maya');
    assert.equal(saved[0].isFavorite, true);
    assert.equal(saved[0].nickname, "Maya's iPhone");

    const hydrated = await hydrateHistory();
    assert.equal(hydrated.devices.length, 0);
    assert.equal(hydrated.peerPreferences.length, 1);
    assert.equal(hydrated.peerPreferences[0].nickname, "Maya's iPhone");

    // Clearing nickname while keeping favorite status persists isFavorite: true
    await putPeerPreference({
      ...saved[0],
      nickname: null,
    });
    const afterClearNickname = await getAllPeerPreferences();
    assert.equal(afterClearNickname.length, 1);
    assert.equal(afterClearNickname[0].isFavorite, true);
    assert.equal(afterClearNickname[0].nickname, null);

    // Deleting removes the record cleanly
    await deletePeerPreference('dev_maya');
    const afterDelete = await getAllPeerPreferences();
    assert.equal(afterDelete.length, 0);
  });

  it('commits 200 saved peers via putPeerPreferences in 1 readwrite transaction and 1 store.count() call', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const batch: PeerPreference[] = Array.from({ length: PEER_PREFERENCES_LIMIT }, (_, idx) => ({
      deviceId: `dev_${idx}`,
      isFavorite: true,
      nickname: `Peer ${idx}`,
      lastKnownName: `Device ${idx}`,
      lastKnownOs: idx % 2 === 0 ? 'macOS' : 'iOS',
      pinnedAt: 1000 + idx,
      lastSeenAt: 2000 + idx,
    }));

    mock.resetStats();
    await putPeerPreferences(batch);

    const rwTxs = mock
      .getTransactions()
      .filter((tx) => tx.mode === 'readwrite' && tx.storeNames.includes('peerPreferences'));
    assert.equal(rwTxs.length, 1, '200-peer batch must commit in exactly 1 readwrite transaction');
    assert.equal(
      mock.getCountCalls('peerPreferences'),
      1,
      '200-peer batch must run pruneStoreByIndex (store.count) exactly once'
    );
    assert.equal(mock.getStoreRecords('peerPreferences').length, PEER_PREFERENCES_LIMIT);

    // Startup hydration executes 1 readonly transaction across all stores and 1 getAll() on peerPreferences
    mock.resetStats();
    const hydrated = await hydrateHistory();
    const roTxs = mock.getTransactions().filter((tx) => tx.mode === 'readonly');
    assert.equal(roTxs.length, 1, 'hydrateHistory must open exactly 1 shared readonly transaction');
    assert.equal(
      mock.getGetAllCalls('peerPreferences'),
      1,
      'hydrateHistory must perform exactly 1 getAll() scan of peerPreferences'
    );
    assert.equal(hydrated.peerPreferences.length, PEER_PREFERENCES_LIMIT);

    // Empty or invalid batches do not open a transaction
    mock.resetStats();
    await putPeerPreferences([]);
    await putPeerPreferences([
      {
        deviceId: 'dev_dropped',
        isFavorite: false,
        nickname: '   ',
        lastKnownName: 'Ignored',
        lastKnownOs: 'Browser',
        pinnedAt: null,
        lastSeenAt: 5000,
      },
    ]);
    assert.equal(mock.getTransactions().length, 0);
  });
});

describe('peerPreferencesSync debounced batching & conflict resolution', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    resetHistoryDBForTesting();
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  it('coalesces rapid onlineDevices updates within the debounce window into 1 batched putPeerPreferences transaction', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    let currentTime = 100_000;
    const prefs: Record<string, PeerPreference> = {
      dev_1: {
        deviceId: 'dev_1',
        isFavorite: true,
        nickname: 'Mac',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 1000,
        lastSeenAt: 10_000,
      },
      dev_2: {
        deviceId: 'dev_2',
        isFavorite: true,
        nickname: 'Phone',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 2000,
        lastSeenAt: 10_000,
      },
    };
    await putPeerPreferences(Object.values(prefs));
    mock.resetStats();

    const appliedBatches: PeerPreference[][] = [];
    const controller = createPeerPreferenceSyncController({
      debounceMs: 30,
      now: () => currentTime,
      getCurrentPreferences: () => prefs,
      onFlushApplied: (batch) => {
        appliedBatches.push(batch);
        for (const item of batch) {
          prefs[item.deviceId] = item;
        }
      },
      putBatch: putPeerPreferences,
      putSingle: putPeerPreference,
      deleteSingle: deletePeerPreference,
    });

    // Rapid burst of 3 presence updates inside the 30ms debounce window
    controller.enqueueOnlineDevices([{ id: 'dev_1', name: 'MacBook Pro', os: 'macOS' }]);
    currentTime += 10;
    controller.enqueueOnlineDevices([{ id: 'dev_2', name: 'iPhone 16', os: 'iOS' }]);
    currentTime += 10;
    controller.enqueueOnlineDevices([
      { id: 'dev_1', name: 'MacBook Pro M4', os: 'macOS' },
      { id: 'dev_2', name: 'iPhone 16', os: 'iOS' },
    ]);

    assert.equal(mock.getTransactions().length, 0, 'writes must be buffered during debounce window');

    await new Promise((resolve) => setTimeout(resolve, 60));

    const rwTxs = mock
      .getTransactions()
      .filter((tx) => tx.mode === 'readwrite' && tx.storeNames.includes('peerPreferences'));
    assert.equal(rwTxs.length, 1, 'rapid burst must commit in 1 batched readwrite transaction');
    assert.equal(appliedBatches.length, 1);
    assert.equal(appliedBatches[0].length, 2);

    const stored = indexPeerPreferences(await getAllPeerPreferences());
    assert.equal(stored.dev_1.lastKnownName, 'MacBook Pro M4');
    assert.equal(stored.dev_2.lastKnownName, 'iPhone 16');
    assert.equal(stored.dev_1.lastSeenAt, 100_020);
    assert.equal(stored.dev_2.lastSeenAt, 100_010);
  });

  it('preserves explicit user edits (favorite toggle, nickname change, and deletion) made during a pending debounce window', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    let currentTime = 200_000;
    const prefs: Record<string, PeerPreference> = {
      dev_fav: {
        deviceId: 'dev_fav',
        isFavorite: true,
        nickname: 'Old Nick',
        lastKnownName: 'iPad',
        lastKnownOs: 'iOS',
        pinnedAt: 1000,
        lastSeenAt: 10_000,
      },
      dev_del: {
        deviceId: 'dev_del',
        isFavorite: true,
        nickname: null,
        lastKnownName: 'Pixel',
        lastKnownOs: 'Android',
        pinnedAt: 1500,
        lastSeenAt: 10_000,
      },
      dev_bg: {
        deviceId: 'dev_bg',
        isFavorite: true,
        nickname: 'Studio Mac',
        lastKnownName: 'Mac Studio',
        lastKnownOs: 'macOS',
        pinnedAt: 2000,
        lastSeenAt: 10_000,
      },
    };
    await putPeerPreferences(Object.values(prefs));
    mock.resetStats();

    const controller = createPeerPreferenceSyncController({
      debounceMs: 40,
      now: () => currentTime,
      getCurrentPreferences: () => prefs,
      onFlushApplied: (batch) => {
        for (const item of batch) {
          if (prefs[item.deviceId]) {
            prefs[item.deviceId] = item;
          }
        }
      },
      putBatch: putPeerPreferences,
      putSingle: putPeerPreference,
      deleteSingle: deletePeerPreference,
    });

    // Background presence sync buffers updates for all 3 peers
    controller.enqueueOnlineDevices([
      { id: 'dev_fav', name: 'iPad Pro', os: 'iPadOS' },
      { id: 'dev_del', name: 'Pixel 9', os: 'Android' },
      { id: 'dev_bg', name: 'Mac Studio M2', os: 'macOS' },
    ]);

    // User immediately edits dev_fav nickname & unfavorites it, and deletes dev_del during the debounce window
    const favPatch = controller.consumePendingPatch('dev_fav');
    const editedFav: PeerPreference = {
      ...prefs.dev_fav,
      isFavorite: false,
      pinnedAt: null,
      nickname: 'New Nick',
      lastKnownName: favPatch?.lastKnownName ?? prefs.dev_fav.lastKnownName,
      lastKnownOs: favPatch?.lastKnownOs ?? prefs.dev_fav.lastKnownOs,
      lastSeenAt: favPatch?.lastSeenAt ?? prefs.dev_fav.lastSeenAt,
    };
    prefs.dev_fav = editedFav;
    await controller.persistImmediatePut(editedFav);

    controller.consumePendingPatch('dev_del');
    delete prefs.dev_del;
    await controller.persistImmediateDelete('dev_del');

    // Another presence update arrives for dev_fav and dev_del before the debounce timer fires
    currentTime += 5;
    controller.enqueueOnlineDevices([
      { id: 'dev_fav', name: 'iPad Pro 13', os: 'iPadOS' },
      { id: 'dev_del', name: 'Pixel 9 Pro', os: 'Android' },
    ]);

    // Wait for debounced flush to complete
    await new Promise((resolve) => setTimeout(resolve, 70));

    const stored = indexPeerPreferences(await getAllPeerPreferences());
    assert.equal(stored.dev_fav.isFavorite, false, 'user unfavorite must not be overwritten by debounce flush');
    assert.equal(stored.dev_fav.nickname, 'New Nick', 'user nickname must not be overwritten by debounce flush');
    assert.equal(stored.dev_fav.lastKnownName, 'iPad Pro 13', 'newer background metadata still merges cleanly');
    assert.equal(stored.dev_del, undefined, 'deleted peer must not be resurrected by debounce flush');
    assert.equal(stored.dev_bg.lastKnownName, 'Mac Studio M2', 'unaffected buffered peer flushes normally');
  });

  it('flushes pending buffered updates immediately on dispose/teardown without firing post-unmount state callbacks', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const prefs: Record<string, PeerPreference> = {
      dev_1: {
        deviceId: 'dev_1',
        isFavorite: true,
        nickname: 'Mac',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 1000,
        lastSeenAt: 10_000,
      },
    };
    await putPeerPreferences(Object.values(prefs));

    let flushCallbackCount = 0;
    const controller = createPeerPreferenceSyncController({
      debounceMs: 10_000,
      now: () => 500_000,
      getCurrentPreferences: () => prefs,
      onFlushApplied: () => {
        flushCallbackCount += 1;
      },
      putBatch: putPeerPreferences,
      putSingle: putPeerPreference,
      deleteSingle: deletePeerPreference,
    });

    controller.enqueueOnlineDevices([{ id: 'dev_1', name: 'MacBook Air', os: 'macOS' }]);
    assert.equal(controller.hasPending(), true);

    await controller.dispose();
    assert.equal(controller.hasPending(), false);
    assert.equal(flushCallbackCount, 0, 'dispose must not trigger React setState after unmount');

    const stored = indexPeerPreferences(await getAllPeerPreferences());
    assert.equal(stored.dev_1.lastKnownName, 'MacBook Air');
    assert.equal(stored.dev_1.lastSeenAt, 500_000);
  });

  it('wires shared hydration from useWebSocket -> RoomDashboardApp -> usePeerPreferences with standalone fallback and pagehide flush', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const wsSrc = fs.readFileSync(path.resolve(testDir, '../src/hooks/useWebSocket.ts'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(testDir, '../src/RoomDashboardApp.tsx'), 'utf8');
    const hookSrc = fs.readFileSync(
      path.resolve(testDir, '../src/hooks/usePeerPreferences.ts'),
      'utf8'
    );

    assert.ok(
      wsSrc.includes('setHydratedPeerPreferences(persistedPeerPreferences)'),
      'useWebSocket must expose peerPreferences from its mount hydrateHistory() call'
    );
    assert.ok(
      appSrc.includes('usePeerPreferences(\n    cleanDevices,\n    { hydratedPeerPreferences }') ||
        appSrc.includes('usePeerPreferences(cleanDevices, { hydratedPeerPreferences })'),
      'RoomDashboardApp must pass hydratedPeerPreferences from useWebSocket into usePeerPreferences'
    );
    assert.ok(
      hookSrc.includes('if (hasSharedHydration) return;') &&
        hookSrc.includes('getAllPeerPreferences()'),
      'usePeerPreferences must skip mount getAllPeerPreferences() when shared hydration is provided while keeping standalone fallback'
    );
    assert.ok(
      hookSrc.includes("window.addEventListener('pagehide', handlePageHide)") &&
        hookSrc.includes('controller.dispose()'),
      'usePeerPreferences must register pagehide and unmount flush cleanup'
    );
  });
});

describe('buildPeerPreferenceRecord helper', () => {
  it('returns null when a peer is neither favorited nor nicknamed', () => {
    const result = buildPeerPreferenceRecord({
      deviceId: 'dev_empty',
      peer: { deviceId: 'dev_empty', name: 'MacBook', os: 'macOS', lastSeenAt: 5000 },
      isFavorite: false,
      nickname: null,
      now: 10_000,
    });
    assert.equal(result, null);
  });

  it('applies exact metadata fallback order (peer -> bufferedPatch -> existing -> defaults)', () => {
    const existing: PeerPreference = {
      deviceId: 'dev_1',
      isFavorite: true,
      nickname: 'Desk Mac',
      lastKnownName: 'Existing Name',
      lastKnownOs: 'macOS',
      pinnedAt: 1234,
      lastSeenAt: 2000,
    };

    // 1. Live peer fields take precedence over bufferedPatch and existing
    assert.deepEqual(
      buildPeerPreferenceRecord({
        deviceId: 'dev_1',
        peer: { deviceId: 'dev_1', name: '  Live Mac  ', os: 'Linux', lastSeenAt: 4000 },
        isFavorite: true,
        nickname: 'Desk Mac',
        existing,
        bufferedPatch: {
          lastKnownName: 'Buffered Name',
          lastKnownOs: 'Windows',
          lastSeenAt: 3000,
        },
        now: 9000,
      }),
      {
        deviceId: 'dev_1',
        isFavorite: true,
        nickname: 'Desk Mac',
        lastKnownName: 'Live Mac',
        lastKnownOs: 'Linux',
        pinnedAt: 1234,
        lastSeenAt: 4000,
      }
    );

    // 2. Whitespace-only peer.name and empty peer.os fall back to bufferedPatch
    assert.deepEqual(
      buildPeerPreferenceRecord({
        deviceId: 'dev_1',
        peer: { deviceId: 'dev_1', name: '   ', os: '' },
        isFavorite: false,
        nickname: 'Desk Mac',
        existing,
        bufferedPatch: {
          lastKnownName: 'Buffered Name',
          lastKnownOs: 'Windows',
          lastSeenAt: 3000,
        },
        now: 9000,
      }),
      {
        deviceId: 'dev_1',
        isFavorite: false,
        nickname: 'Desk Mac',
        lastKnownName: 'Buffered Name',
        lastKnownOs: 'Windows',
        pinnedAt: null,
        lastSeenAt: 3000,
      }
    );

    // 3. Without bufferedPatch, falls back to existing record
    assert.deepEqual(
      buildPeerPreferenceRecord({
        deviceId: 'dev_1',
        peer: { deviceId: 'dev_1', name: '', os: '' },
        isFavorite: true,
        nickname: null,
        existing: { ...existing, pinnedAt: 0 },
        now: 9000,
      }),
      {
        deviceId: 'dev_1',
        isFavorite: true,
        nickname: null,
        lastKnownName: 'Existing Name',
        lastKnownOs: 'macOS',
        pinnedAt: 0,
        lastSeenAt: 2000,
      }
    );

    // 4. Without peer metadata, bufferedPatch, or existing, falls back to defaults and now
    assert.deepEqual(
      buildPeerPreferenceRecord({
        deviceId: 'dev_new',
        peer: { deviceId: 'dev_new', name: '  ', os: '' },
        isFavorite: true,
        nickname: null,
        now: 9000,
      }),
      {
        deviceId: 'dev_new',
        isFavorite: true,
        nickname: null,
        lastKnownName: 'Device',
        lastKnownOs: 'Browser',
        pinnedAt: 9000,
        lastSeenAt: 9000,
      }
    );
  });
});
