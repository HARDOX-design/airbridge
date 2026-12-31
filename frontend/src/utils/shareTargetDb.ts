import type { StagedShareRecord } from './shareTarget.ts';

const SHARE_DB_NAME = 'airbridge-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'pending-shares';

function openShareDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(SHARE_DB_NAME, SHARE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

/**
 * Reads all non-expired staged share records from IndexedDB and deletes them
 * (along with any expired records) so storage is cleaned up immediately.
 */
export async function consumeStagedShares(): Promise<StagedShareRecord[]> {
  if (typeof indexedDB === 'undefined') return [];

  let db: IDBDatabase | null = null;
  try {
    db = await openShareDb();
    const database = db;
    const records = await new Promise<StagedShareRecord[]>((resolve, reject) => {
      const tx = database.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const req = store.getAll();
      const now = Date.now();
      let validRecords: StagedShareRecord[] = [];

      req.onsuccess = () => {
        const all = Array.isArray(req.result) ? (req.result as StagedShareRecord[]) : [];
        validRecords = all
          .filter((item) => item && typeof item.expiresAt === 'number' && item.expiresAt > now)
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        // Delete every record we read (both valid consumed items and expired items)
        for (const item of all) {
          if (item?.id) {
            store.delete(item.id);
          }
        }
      };

      req.onerror = () => reject(req.error || new Error('Failed to read staged shares'));
      tx.oncomplete = () => resolve(validRecords);
      tx.onerror = () => reject(tx.error || new Error('Failed to consume staged shares'));
      tx.onabort = () => reject(tx.error || new Error('Staged share transaction aborted'));
    });

    return records;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
