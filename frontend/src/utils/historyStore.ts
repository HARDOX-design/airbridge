import type { ChatMessage, ClipboardItem, ConnectedDevice } from '../hooks/useWebSocket';
import {
  PEER_PREFERENCES_LIMIT,
  sanitizePeerPreferences,
  type PeerPreference,
} from './peerPreferences.ts';
import type { PendingOutboxMessage } from './chatChannels';
import { sanitizeChatAttachments } from './chatAttachments.ts';

export type { PeerPreference };

const DB_NAME = 'airbridge_history';
export const HISTORY_DB_VERSION = 4;

const STORE_CHAT = 'chat';
const STORE_CLIPBOARD = 'clipboard';
const STORE_DEVICES = 'devices';
const STORE_PEER_PREFERENCES = 'peerPreferences';
const STORE_OUTBOX = 'dm_outbox';

const INDEX_TIMESTAMP = 'timestamp';
const INDEX_UNPINNED_TIMESTAMP = 'unpinnedTimestamp';
const INDEX_CONNECTED_AT = 'connectedAt';
const INDEX_LAST_SEEN_AT = 'lastSeenAt';
const INDEX_TARGET_ID = 'targetId';

type StoredClipboardItem = ClipboardItem & {
  unpinnedTimestamp?: number;
};

function toStoredClipboardItem(item: ClipboardItem | StoredClipboardItem): StoredClipboardItem {
  const normalized: StoredClipboardItem = { ...item };
  if (normalized.pinned === true) {
    delete normalized.unpinnedTimestamp;
    return normalized;
  }
  normalized.unpinnedTimestamp =
    typeof normalized.timestamp === 'number' && Number.isFinite(normalized.timestamp)
      ? normalized.timestamp
      : 0;
  return normalized;
}

function fromStoredClipboardItem(item: StoredClipboardItem): ClipboardItem {
  if (!item || typeof item !== 'object' || !Object.prototype.hasOwnProperty.call(item, 'unpinnedTimestamp')) {
    return item;
  }
  const clean: StoredClipboardItem = { ...item };
  delete clean.unpinnedTimestamp;
  return clean;
}

const LEGACY_CHAT_KEY = 'airbridge_chat_history';
const LEGACY_CLIPBOARD_KEY = 'airbridge_clipboard_history';
const LEGACY_DEVICES_KEY = 'airbridge_cached_devices';

export const CHAT_HISTORY_LIMIT = 500;
export const CLIPBOARD_HISTORY_LIMIT = 50;
export const OUTBOX_LIMIT_PER_PEER = 50;
const CACHED_DEVICES_LIMIT = 50;

export interface HydratedHistory {
  chatMessages: ChatMessage[];
  clipboardItems: ClipboardItem[];
  devices: ConnectedDevice[];
  peerPreferences: PeerPreference[];
  outboxMessages: PendingOutboxMessage[];
}

type StoreKey = 'chat' | 'clipboard' | 'devices' | 'peerPreferences' | 'outbox';

const storeGenerations: Record<StoreKey, number> = {
  chat: 0,
  clipboard: 0,
  devices: 0,
  peerPreferences: 0,
  outbox: 0,
};

let dbPromise: Promise<IDBDatabase | null> | null = null;
let migrationPromise: Promise<void> | null = null;

function openHistoryDB(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) {
        dbPromise = null;
        resolve(null);
        return;
      }

      const request = indexedDB.open(DB_NAME, HISTORY_DB_VERSION);

      request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
        try {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_CHAT)) {
            const chatStore = db.createObjectStore(STORE_CHAT, { keyPath: 'id' });
            chatStore.createIndex(INDEX_TIMESTAMP, 'timestamp', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_CLIPBOARD)) {
            const clipboardStore = db.createObjectStore(STORE_CLIPBOARD, { keyPath: 'id' });
            clipboardStore.createIndex(INDEX_TIMESTAMP, 'timestamp', { unique: false });
            clipboardStore.createIndex(INDEX_UNPINNED_TIMESTAMP, 'unpinnedTimestamp', { unique: false });
          } else if (request.transaction) {
            const clipboardStore = request.transaction.objectStore(STORE_CLIPBOARD);
            const createdUnpinnedIndex =
              !clipboardStore.indexNames ||
              !clipboardStore.indexNames.contains(INDEX_UNPINNED_TIMESTAMP);
            if (createdUnpinnedIndex) {
              clipboardStore.createIndex(INDEX_UNPINNED_TIMESTAMP, 'unpinnedTimestamp', { unique: false });
            }
            if (createdUnpinnedIndex || (typeof event?.oldVersion === 'number' && event.oldVersion < 4)) {
              const cursorReq = clipboardStore.openCursor();
              cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor) return;
                const record = cursor.value as StoredClipboardItem | undefined;
                if (record && typeof record === 'object') {
                  const normalized = toStoredClipboardItem(record);
                  const needsUpdate =
                    record.pinned === true
                      ? Object.prototype.hasOwnProperty.call(record, 'unpinnedTimestamp')
                      : record.unpinnedTimestamp !== normalized.unpinnedTimestamp;
                  if (needsUpdate) {
                    cursor.update(normalized);
                  }
                }
                cursor.continue();
              };
            }
          }
          if (!db.objectStoreNames.contains(STORE_DEVICES)) {
            const devicesStore = db.createObjectStore(STORE_DEVICES, { keyPath: 'id' });
            devicesStore.createIndex(INDEX_CONNECTED_AT, 'connectedAt', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_PEER_PREFERENCES)) {
            const prefStore = db.createObjectStore(STORE_PEER_PREFERENCES, { keyPath: 'deviceId' });
            prefStore.createIndex(INDEX_LAST_SEEN_AT, 'lastSeenAt', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
            const outboxStore = db.createObjectStore(STORE_OUTBOX, { keyPath: 'id' });
            outboxStore.createIndex(INDEX_TIMESTAMP, 'timestamp', { unique: false });
            outboxStore.createIndex(INDEX_TARGET_ID, 'targetId', { unique: false });
          }
        } catch {
          // Schema upgrade errors will surface via request.onerror/onabort
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };

      request.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function safeReadLegacyArray(key: string): { exists: boolean; items: unknown[] } {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return { exists: false, items: [] };
    }
    const parsed = JSON.parse(raw);
    return { exists: true, items: Array.isArray(parsed) ? parsed : [] };
  } catch {
    return { exists: true, items: [] };
  }
}

function safeRemoveLegacyKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

export function sanitizeChatMessages(items: unknown[]): ChatMessage[] {
  const map = new Map<string, ChatMessage>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ChatMessage>;
    if (typeof candidate.id !== 'string' || !candidate.id) continue;
    const timestamp =
      typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp)
        ? candidate.timestamp
        : 0;
    const targetId =
      typeof candidate.targetId === 'string' && candidate.targetId.trim().length > 0
        ? candidate.targetId.trim()
        : undefined;
    const targetName =
      targetId && typeof candidate.targetName === 'string' && candidate.targetName.trim().length > 0
        ? candidate.targetName.trim()
        : undefined;
    const attachments = sanitizeChatAttachments(candidate.attachments);
    map.set(candidate.id, {
      id: candidate.id,
      text: typeof candidate.text === 'string' ? candidate.text : '',
      from: typeof candidate.from === 'string' ? candidate.from : '',
      fromId: typeof candidate.fromId === 'string' ? candidate.fromId : '',
      timestamp,
      ...(targetId ? { targetId } : {}),
      ...(targetName ? { targetName } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }
  const sorted = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
  return sorted.length > CHAT_HISTORY_LIMIT ? sorted.slice(-CHAT_HISTORY_LIMIT) : sorted;
}

export function sanitizeOutboxMessages(items: unknown[]): PendingOutboxMessage[] {
  const map = new Map<string, PendingOutboxMessage>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<PendingOutboxMessage>;
    if (typeof candidate.id !== 'string' || !candidate.id.trim()) continue;
    const targetId =
      typeof candidate.targetId === 'string' && candidate.targetId.trim().length > 0
        ? candidate.targetId.trim()
        : '';
    if (!targetId) continue;
    const text = typeof candidate.text === 'string' ? candidate.text.trim() : '';
    const attachments = sanitizeChatAttachments(candidate.attachments);
    if (!text && attachments.length === 0) continue;
    const timestamp =
      typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp)
        ? candidate.timestamp
        : 0;
    const targetName =
      typeof candidate.targetName === 'string' && candidate.targetName.trim().length > 0
        ? candidate.targetName.trim()
        : undefined;
    // Normalize in-flight 'sending' items back to 'queued' on hydration
    const status = candidate.status === 'rejected' ? 'rejected' : 'queued';
    const errorReason =
      typeof candidate.errorReason === 'string' && candidate.errorReason.trim().length > 0
        ? candidate.errorReason.trim()
        : undefined;

    map.set(candidate.id, {
      id: candidate.id.trim(),
      text,
      from: typeof candidate.from === 'string' ? candidate.from : '',
      fromId: typeof candidate.fromId === 'string' ? candidate.fromId : '',
      targetId,
      ...(targetName ? { targetName } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      timestamp,
      status,
      ...(errorReason ? { errorReason } : {}),
    });
  }

  const sorted = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
  const perPeerCounts = new Map<string, number>();
  const capped: PendingOutboxMessage[] = [];
  for (const msg of sorted) {
    const count = perPeerCounts.get(msg.targetId) || 0;
    if (count >= OUTBOX_LIMIT_PER_PEER) continue;
    perPeerCounts.set(msg.targetId, count + 1);
    capped.push(msg);
  }
  return capped;
}

export function sanitizeClipboardItems(items: unknown[]): ClipboardItem[] {
  const map = new Map<string, ClipboardItem>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ClipboardItem>;
    if (typeof candidate.id !== 'string' || !candidate.id) continue;
    const timestamp =
      typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp)
        ? candidate.timestamp
        : 0;
    const fromId =
      typeof candidate.fromId === 'string' && candidate.fromId.trim().length > 0
        ? candidate.fromId.trim()
        : undefined;
    const isImage = candidate.kind === 'image' && typeof candidate.imageUrl === 'string' && candidate.imageUrl.length > 0;
    const pinned = candidate.pinned === true;
    const pinnedAt =
      pinned && typeof candidate.pinnedAt === 'number' && Number.isFinite(candidate.pinnedAt)
        ? candidate.pinnedAt
        : undefined;
    map.set(candidate.id, {
      id: candidate.id,
      kind: isImage ? 'image' : 'text',
      text: typeof candidate.text === 'string' ? candidate.text : '',
      ...(isImage
        ? {
            imageId: typeof candidate.imageId === 'string' ? candidate.imageId : undefined,
            imageUrl: candidate.imageUrl,
            mimeType: typeof candidate.mimeType === 'string' ? candidate.mimeType : undefined,
            size: typeof candidate.size === 'number' && Number.isFinite(candidate.size) ? candidate.size : undefined,
            filename: typeof candidate.filename === 'string' ? candidate.filename : undefined,
            sha256: typeof candidate.sha256 === 'string' ? candidate.sha256 : undefined,
          }
        : {}),
      from: typeof candidate.from === 'string' ? candidate.from : '',
      ...(fromId ? { fromId } : {}),
      timestamp,
      isUrl: Boolean(candidate.isUrl),
      isPhone: Boolean(candidate.isPhone),
      ...(pinned ? { pinned: true, ...(pinnedAt !== undefined ? { pinnedAt } : {}) } : {}),
    });
  }
  const all = Array.from(map.values());
  const pinnedItems = all
    .filter((item) => item.pinned === true)
    .sort((a, b) => (b.pinnedAt ?? b.timestamp) - (a.pinnedAt ?? a.timestamp));
  const unpinnedItems = all
    .filter((item) => item.pinned !== true)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, CLIPBOARD_HISTORY_LIMIT);
  return [...pinnedItems, ...unpinnedItems];
}

function sanitizeDevices(items: unknown[]): ConnectedDevice[] {
  const map = new Map<string, ConnectedDevice>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ConnectedDevice>;
    if (typeof candidate.id !== 'string' || !candidate.id) continue;
    const connectedAt =
      typeof candidate.connectedAt === 'number' && Number.isFinite(candidate.connectedAt)
        ? candidate.connectedAt
        : 0;
    map.set(candidate.id, {
      id: candidate.id,
      name: typeof candidate.name === 'string' ? candidate.name : 'Device',
      os: candidate.os || 'Browser',
      ip: typeof candidate.ip === 'string' ? candidate.ip : '',
      connectedAt,
      battery: candidate.battery ?? null,
    });
  }
  return Array.from(map.values()).slice(0, CACHED_DEVICES_LIMIT);
}

function pruneStoreByIndex(
  store: IDBObjectStore,
  indexName: string,
  limit: number
): void {
  try {
    const countReq = store.count();
    countReq.onsuccess = () => {
      const excess = countReq.result - limit;
      if (excess <= 0) return;

      let deleted = 0;
      const cursorReq = store.index(indexName).openKeyCursor(null, 'next');
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || deleted >= excess) return;
        store.delete(cursor.primaryKey);
        deleted += 1;
        if (deleted < excess) {
          cursor.continue();
        }
      };
    };
  } catch {
    // ignore pruning errors inside transaction
  }
}

function migrateLegacyStorageIfNeeded(): Promise<void> {
  if (migrationPromise) return migrationPromise;

  migrationPromise = (async () => {
    const legacyChat = safeReadLegacyArray(LEGACY_CHAT_KEY);
    const legacyClipboard = safeReadLegacyArray(LEGACY_CLIPBOARD_KEY);
    const legacyDevices = safeReadLegacyArray(LEGACY_DEVICES_KEY);

    if (!legacyChat.exists && !legacyClipboard.exists && !legacyDevices.exists) {
      return;
    }

    const capturedGenerations: Record<StoreKey, number> = {
      chat: storeGenerations.chat,
      clipboard: storeGenerations.clipboard,
      devices: storeGenerations.devices,
      peerPreferences: storeGenerations.peerPreferences,
      outbox: storeGenerations.outbox,
    };

    const chatToMigrate = legacyChat.exists ? sanitizeChatMessages(legacyChat.items) : [];
    const clipboardToMigrate = legacyClipboard.exists ? sanitizeClipboardItems(legacyClipboard.items) : [];
    const devicesToMigrate = legacyDevices.exists ? sanitizeDevices(legacyDevices.items) : [];

    const db = await openHistoryDB();
    if (!db) {
      return;
    }

    const storesToOpen: string[] = [];
    const migrateChat = legacyChat.exists && storeGenerations.chat === capturedGenerations.chat;
    const migrateClipboard = legacyClipboard.exists && storeGenerations.clipboard === capturedGenerations.clipboard;
    const migrateDevices = legacyDevices.exists && storeGenerations.devices === capturedGenerations.devices;

    if (migrateChat) storesToOpen.push(STORE_CHAT);
    if (migrateClipboard) storesToOpen.push(STORE_CLIPBOARD);
    if (migrateDevices) storesToOpen.push(STORE_DEVICES);

    if (storesToOpen.length === 0) {
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(storesToOpen, 'readwrite');

        if (migrateChat) {
          const chatStore = tx.objectStore(STORE_CHAT);
          for (const msg of chatToMigrate) {
            chatStore.put(msg);
          }
          pruneStoreByIndex(chatStore, INDEX_TIMESTAMP, CHAT_HISTORY_LIMIT);
        }

        if (migrateClipboard) {
          const clipboardStore = tx.objectStore(STORE_CLIPBOARD);
          for (const item of clipboardToMigrate) {
            clipboardStore.put(toStoredClipboardItem(item));
          }
          pruneUnpinnedClipboardStore(clipboardStore, CLIPBOARD_HISTORY_LIMIT);
        }

        if (migrateDevices) {
          const devicesStore = tx.objectStore(STORE_DEVICES);
          for (const device of devicesToMigrate) {
            devicesStore.put(device);
          }
          pruneStoreByIndex(devicesStore, INDEX_CONNECTED_AT, CACHED_DEVICES_LIMIT);
        }

        tx.oncomplete = () => {
          if (migrateChat) safeRemoveLegacyKey(LEGACY_CHAT_KEY);
          if (migrateClipboard) safeRemoveLegacyKey(LEGACY_CLIPBOARD_KEY);
          if (migrateDevices) safeRemoveLegacyKey(LEGACY_DEVICES_KEY);
          resolve();
        };

        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  })();

  return migrationPromise;
}

function readAllByIndex<T>(
  tx: IDBTransaction,
  storeName: string,
  indexName: string
): Promise<T[]> {
  return new Promise<T[]>((resolve) => {
    try {
      const store = tx.objectStore(storeName);
      const req = store.index(indexName).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function hydrateHistory(): Promise<HydratedHistory> {
  const capturedGenerations: Record<StoreKey, number> = {
    chat: storeGenerations.chat,
    clipboard: storeGenerations.clipboard,
    devices: storeGenerations.devices,
    peerPreferences: storeGenerations.peerPreferences,
    outbox: storeGenerations.outbox,
  };

  await migrateLegacyStorageIfNeeded();

  const db = await openHistoryDB();
  if (!db) {
    return { chatMessages: [], clipboardItems: [], devices: [], peerPreferences: [], outboxMessages: [] };
  }

  try {
    const stores = [STORE_CHAT, STORE_CLIPBOARD, STORE_DEVICES];
    const hasPeerPrefsStore = db.objectStoreNames.contains(STORE_PEER_PREFERENCES);
    const hasOutboxStore = db.objectStoreNames.contains(STORE_OUTBOX);
    if (hasPeerPrefsStore) {
      stores.push(STORE_PEER_PREFERENCES);
    }
    if (hasOutboxStore) {
      stores.push(STORE_OUTBOX);
    }

    const tx = db.transaction(stores, 'readonly');
    const [chatRaw, clipboardRaw, devicesRaw, peerPrefsRaw, outboxRaw] = await Promise.all([
      readAllByIndex<ChatMessage>(tx, STORE_CHAT, INDEX_TIMESTAMP),
      readAllByIndex<StoredClipboardItem>(tx, STORE_CLIPBOARD, INDEX_TIMESTAMP),
      readAllByIndex<ConnectedDevice>(tx, STORE_DEVICES, INDEX_CONNECTED_AT),
      hasPeerPrefsStore
        ? readAllByIndex<PeerPreference>(tx, STORE_PEER_PREFERENCES, INDEX_LAST_SEEN_AT)
        : Promise.resolve<PeerPreference[]>([]),
      hasOutboxStore
        ? readAllByIndex<PendingOutboxMessage>(tx, STORE_OUTBOX, INDEX_TIMESTAMP)
        : Promise.resolve<PendingOutboxMessage[]>([]),
    ]);

    const chatMessages =
      storeGenerations.chat === capturedGenerations.chat
        ? chatRaw.slice(-CHAT_HISTORY_LIMIT)
        : [];
    const clipboardItems =
      storeGenerations.clipboard === capturedGenerations.clipboard
        ? clipboardRaw.reverse().slice(0, CLIPBOARD_HISTORY_LIMIT).map(fromStoredClipboardItem)
        : [];
    const devices =
      storeGenerations.devices === capturedGenerations.devices
        ? devicesRaw.slice(0, CACHED_DEVICES_LIMIT)
        : [];
    const peerPreferences =
      storeGenerations.peerPreferences === capturedGenerations.peerPreferences
        ? sanitizePeerPreferences(peerPrefsRaw)
        : [];
    const outboxMessages =
      storeGenerations.outbox === capturedGenerations.outbox
        ? sanitizeOutboxMessages(outboxRaw)
        : [];

    return { chatMessages, clipboardItems, devices, peerPreferences, outboxMessages };
  } catch {
    return { chatMessages: [], clipboardItems: [], devices: [], peerPreferences: [], outboxMessages: [] };
  }
}

export async function putChatMessage(message: ChatMessage): Promise<void> {
  const gen = storeGenerations.chat;
  const db = await openHistoryDB();
  if (!db || storeGenerations.chat !== gen) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAT, 'readwrite');
      const store = tx.objectStore(STORE_CHAT);
      store.put(message);
      pruneStoreByIndex(store, INDEX_TIMESTAMP, CHAT_HISTORY_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putChatMessages(messages: ChatMessage[]): Promise<void> {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const gen = storeGenerations.chat;
  const db = await openHistoryDB();
  if (!db || storeGenerations.chat !== gen) return;

  const trimmed =
    messages.length > CHAT_HISTORY_LIMIT
      ? [...messages].sort((a, b) => a.timestamp - b.timestamp).slice(-CHAT_HISTORY_LIMIT)
      : messages;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAT, 'readwrite');
      const store = tx.objectStore(STORE_CHAT);
      for (const msg of trimmed) {
        if (msg && typeof msg.id === 'string') {
          store.put(msg);
        }
      }
      pruneStoreByIndex(store, INDEX_TIMESTAMP, CHAT_HISTORY_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function pruneUnpinnedClipboardStore(store: IDBObjectStore, limit: number): void {
  try {
    if (store.indexNames?.contains(INDEX_UNPINNED_TIMESTAMP)) {
      const unpinnedIndex = store.index(INDEX_UNPINNED_TIMESTAMP);
      const countReq = unpinnedIndex.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - limit;
        if (excess <= 0) return;

        let deleted = 0;
        const cursorReq = unpinnedIndex.openKeyCursor(null, 'next');
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || deleted >= excess) return;
          store.delete(cursor.primaryKey);
          deleted += 1;
          if (deleted < excess) {
            cursor.continue();
          }
        };
      };
      return;
    }

    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const records = (allReq.result || []) as ClipboardItem[];
      const unpinned = records
        .filter((item) => item && item.pinned !== true)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      const excess = unpinned.length - limit;
      if (excess <= 0) return;
      for (let i = 0; i < excess; i += 1) {
        if (unpinned[i]?.id) {
          store.delete(unpinned[i].id);
        }
      }
    };
  } catch {
    // ignore pruning errors
  }
}

export async function putClipboardItem(item: ClipboardItem): Promise<void> {
  const gen = storeGenerations.clipboard;
  const db = await openHistoryDB();
  if (!db || storeGenerations.clipboard !== gen) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CLIPBOARD, 'readwrite');
      const store = tx.objectStore(STORE_CLIPBOARD);
      store.put(toStoredClipboardItem(item));
      pruneUnpinnedClipboardStore(store, CLIPBOARD_HISTORY_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putClipboardItems(items: ClipboardItem[]): Promise<void> {
  if (!Array.isArray(items) || items.length === 0) return;
  const gen = storeGenerations.clipboard;
  const db = await openHistoryDB();
  if (!db || storeGenerations.clipboard !== gen) return;

  const trimmed = sanitizeClipboardItems(items);

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CLIPBOARD, 'readwrite');
      const store = tx.objectStore(STORE_CLIPBOARD);
      for (const item of trimmed) {
        if (item && typeof item.id === 'string') {
          store.put(toStoredClipboardItem(item));
        }
      }
      pruneUnpinnedClipboardStore(store, CLIPBOARD_HISTORY_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function replaceCachedDevices(devices: ConnectedDevice[]): Promise<void> {
  storeGenerations.devices += 1;
  const gen = storeGenerations.devices;
  safeRemoveLegacyKey(LEGACY_DEVICES_KEY);

  const db = await openHistoryDB();
  if (!db || storeGenerations.devices !== gen) return;

  const trimmed = devices.slice(0, CACHED_DEVICES_LIMIT);

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_DEVICES, 'readwrite');
      const store = tx.objectStore(STORE_DEVICES);
      store.clear();
      for (const device of trimmed) {
        if (device && typeof device.id === 'string') {
          store.put(device);
        }
      }
      pruneStoreByIndex(store, INDEX_CONNECTED_AT, CACHED_DEVICES_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearChatHistory(): Promise<void> {
  storeGenerations.chat += 1;
  safeRemoveLegacyKey(LEGACY_CHAT_KEY);

  const db = await openHistoryDB();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAT, 'readwrite');
      tx.objectStore(STORE_CHAT).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearBroadcastChatHistory(): Promise<void> {
  storeGenerations.chat += 1;
  const gen = storeGenerations.chat;

  const db = await openHistoryDB();
  if (!db || storeGenerations.chat !== gen) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAT, 'readwrite');
      const store = tx.objectStore(STORE_CHAT);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const msg = cursor.value as Partial<ChatMessage> | undefined;
        const isPrivate = Boolean(msg && typeof msg.targetId === 'string' && msg.targetId.trim().length > 0);
        if (!isPrivate) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function replaceCachedClipboard(items: ClipboardItem[]): Promise<void> {
  storeGenerations.clipboard += 1;
  const gen = storeGenerations.clipboard;
  safeRemoveLegacyKey(LEGACY_CLIPBOARD_KEY);

  const db = await openHistoryDB();
  if (!db || storeGenerations.clipboard !== gen) return;

  const trimmed = sanitizeClipboardItems(items);

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CLIPBOARD, 'readwrite');
      const store = tx.objectStore(STORE_CLIPBOARD);
      store.clear();
      for (const item of trimmed) {
        if (item && typeof item.id === 'string') {
          store.put(toStoredClipboardItem(item));
        }
      }
      pruneUnpinnedClipboardStore(store, CLIPBOARD_HISTORY_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteClipboardItem(id: string): Promise<void> {
  if (!id) return;
  const gen = storeGenerations.clipboard;
  const db = await openHistoryDB();
  if (!db || storeGenerations.clipboard !== gen) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CLIPBOARD, 'readwrite');
      tx.objectStore(STORE_CLIPBOARD).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearClipboardHistory(): Promise<void> {
  storeGenerations.clipboard += 1;
  safeRemoveLegacyKey(LEGACY_CLIPBOARD_KEY);

  const db = await openHistoryDB();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_CLIPBOARD, 'readwrite');
      tx.objectStore(STORE_CLIPBOARD).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getAllPeerPreferences(): Promise<PeerPreference[]> {
  const db = await openHistoryDB();
  if (!db || !db.objectStoreNames.contains(STORE_PEER_PREFERENCES)) {
    return [];
  }

  try {
    const tx = db.transaction(STORE_PEER_PREFERENCES, 'readonly');
    const raw = await readAllByIndex<PeerPreference>(tx, STORE_PEER_PREFERENCES, INDEX_LAST_SEEN_AT);
    return sanitizePeerPreferences(raw);
  } catch {
    return [];
  }
}

export async function putPeerPreference(preference: PeerPreference): Promise<void> {
  if (!preference || typeof preference.deviceId !== 'string' || !preference.deviceId.trim()) return;
  const sanitized = sanitizePeerPreferences([preference])[0];
  if (!sanitized) {
    await deletePeerPreference(preference.deviceId);
    return;
  }

  storeGenerations.peerPreferences += 1;
  const db = await openHistoryDB();
  if (!db || !db.objectStoreNames.contains(STORE_PEER_PREFERENCES)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_PEER_PREFERENCES, 'readwrite');
      const store = tx.objectStore(STORE_PEER_PREFERENCES);
      store.put(sanitized);
      pruneStoreByIndex(store, INDEX_LAST_SEEN_AT, PEER_PREFERENCES_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putPeerPreferences(preferences: PeerPreference[]): Promise<void> {
  if (!Array.isArray(preferences) || preferences.length === 0) return;
  const sanitized = sanitizePeerPreferences(preferences);
  if (sanitized.length === 0) return;

  storeGenerations.peerPreferences += 1;
  const db = await openHistoryDB();
  if (!db || !db.objectStoreNames.contains(STORE_PEER_PREFERENCES)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_PEER_PREFERENCES, 'readwrite');
      const store = tx.objectStore(STORE_PEER_PREFERENCES);
      for (const pref of sanitized) {
        store.put(pref);
      }
      pruneStoreByIndex(store, INDEX_LAST_SEEN_AT, PEER_PREFERENCES_LIMIT);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putOutboxMessage(message: PendingOutboxMessage): Promise<void> {
  const gen = storeGenerations.outbox;
  const db = await openHistoryDB();
  if (!db || storeGenerations.outbox !== gen || !db.objectStoreNames.contains(STORE_OUTBOX)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      store.put(message);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deletePeerPreference(deviceId: string): Promise<void> {
  const cleanId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanId) return;

  storeGenerations.peerPreferences += 1;
  const db = await openHistoryDB();
  if (!db || !db.objectStoreNames.contains(STORE_PEER_PREFERENCES)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_PEER_PREFERENCES, 'readwrite');
      tx.objectStore(STORE_PEER_PREFERENCES).delete(cleanId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteOutboxMessage(id: string): Promise<void> {
  if (!id) return;
  const gen = storeGenerations.outbox;
  const db = await openHistoryDB();
  if (!db || storeGenerations.outbox !== gen || !db.objectStoreNames.contains(STORE_OUTBOX)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      tx.objectStore(STORE_OUTBOX).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearOutboxMessages(): Promise<void> {
  storeGenerations.outbox += 1;
  const db = await openHistoryDB();
  if (!db || !db.objectStoreNames.contains(STORE_OUTBOX)) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      tx.objectStore(STORE_OUTBOX).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Reset cached database connection handle (used by unit tests).
 */
export function resetHistoryDBForTesting(): void {
  dbPromise = null;
  migrationPromise = null;
}
