import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PEER_NICKNAME_LENGTH,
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
  replaceCachedDevices,
  resetHistoryDBForTesting,
} from '../src/utils/historyStore.ts';

function createMockIndexedDB() {
  let openedVersion = 0;
  const stores = new Map<string, { keyPath: string; records: Map<string, any> }>();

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
        return makeRequest(() => entry.records.size);
      },
      index(indexName: string) {
        return {
          getAll() {
            return makeRequest(() =>
              Array.from(entry.records.values())
                .map((v) => structuredClone(v))
                .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
            );
          },
          openKeyCursor() {
            return makeRequest(() => null);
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
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const n of names) {
        if (!stores.has(n)) throw new Error(`Missing store in tx: ${n}`);
      }
      const tx: any = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          return makeStoreHandle(name);
        },
      };
      queueMicrotask(() => {
        queueMicrotask(() => {
          tx.oncomplete?.();
        });
      });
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

  it('opens airbridge_history at version 3 and preserves peerPreferences across replaceCachedDevices()', async () => {
    assert.equal(HISTORY_DB_VERSION, 3);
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

    assert.equal(mock.getOpenedVersion(), 3);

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
});
