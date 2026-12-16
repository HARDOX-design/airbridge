// AirBridge Service Worker for PWA & Offline Support
const CACHE_NAME = 'airbridge-cache-v4';
const SHARE_DB_NAME = 'airbridge-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'pending-shares';
const SHARE_TTL_MS = 15 * 60 * 1000; // 15 minutes

function openShareDb() {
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

function pruneExpiredShares(db) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const now = Date.now();
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const val = cursor.value;
        if (!val || typeof val.expiresAt !== 'number' || val.expiresAt <= now) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

function stageShareRecord(record) {
  return openShareDb().then(async (db) => {
    try {
      await pruneExpiredShares(db);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(SHARE_STORE_NAME);
        store.put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      });
    } finally {
      db.close();
    }
  });
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const rawFiles = formData.getAll('files');
    const files = rawFiles.filter((entry) => entry instanceof File && (entry.size > 0 || entry.name));

    const title = typeof formData.get('title') === 'string' ? formData.get('title').trim() : '';
    const text = typeof formData.get('text') === 'string' ? formData.get('text').trim() : '';
    const sharedUrl = typeof formData.get('url') === 'string' ? formData.get('url').trim() : '';

    const hasFiles = files.length > 0;
    const hasText = Boolean(title || text || sharedUrl);

    if (!hasFiles && !hasText) {
      return Response.redirect(new URL('/', self.location.origin).toString(), 303);
    }

    const kind = hasFiles ? 'files' : 'text';
    const now = Date.now();
    const record = {
      id: `share_${now}_${Math.random().toString(36).slice(2, 8)}`,
      kind,
      createdAt: now,
      expiresAt: now + SHARE_TTL_MS,
      title: title || undefined,
      text: text || undefined,
      url: sharedUrl || undefined,
      files: hasFiles ? files : undefined,
    };

    await stageShareRecord(record);

    const redirectUrl = new URL(`/?share_target=${kind}`, self.location.origin).toString();
    return Response.redirect(redirectUrl, 303);
  } catch (err) {
    const errorUrl = new URL('/?share_error=storage_failed', self.location.origin).toString();
    return Response.redirect(errorUrl, 303);
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      ),
      openShareDb()
        .then((db) => pruneExpiredShares(db).finally(() => db.close()))
        .catch(() => {}),
    ]).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  const parsedUrl = new URL(url);

  // Intercept Web Share Target POST requests before generic /api/ and POST bypasses
  if (
    event.request.method === 'POST' &&
    parsedUrl.origin === self.location.origin &&
    parsedUrl.pathname === '/share-target'
  ) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  // Let WebSocket, API, and downloads go straight to network without interception
  if (url.includes('/api/') || url.includes('/ws')) {
    return;
  }

  // Skip other POST requests
  if (event.request.method === 'POST') {
    return;
  }

  // Network-first for HTML navigations so UI updates apply immediately on reload, falling back to cache offline
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkResponse;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Stale-while-revalidate for fingerprinted JS/CSS assets
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      const fetchPromise = fetch(event.request).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      }).catch(() => cachedResponse);

      return cachedResponse || fetchPromise;
    })
  );
});

