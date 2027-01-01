// AirBridge Service Worker for PWA, Offline Support & Zero-RAM Parallel Download Streaming
const CACHE_NAME = 'airbridge-cache-v5';
const SHARE_DB_NAME = 'airbridge-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'pending-shares';
const SHARE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SHARE_TARGET_MESSAGE_TYPE = 'AIRBRIDGE_SHARE_TARGET';
const DOWNLOAD_STREAM_PREFIX = '/sw-download/';
const DOWNLOAD_STREAM_TTL_MS = 2 * 60 * 1000; // 2 minutes to initiate navigation
const activeDownloadStreams = new Map();

function sanitizeDownloadFilename(rawName) {
  const cleaned = String(rawName || 'download')
    .replace(/[\r\n"/\\]/g, '_')
    .trim();
  return cleaned || 'download';
}

function registerDownloadStream(id, data, port) {
  const existing = activeDownloadStreams.get(id);
  if (existing) {
    clearTimeout(existing.timer);
    try { existing.port.close(); } catch {}
    activeDownloadStreams.delete(id);
  }

  const timer = setTimeout(() => {
    const entry = activeDownloadStreams.get(id);
    if (entry && entry.port === port) {
      activeDownloadStreams.delete(id);
      try { port.postMessage({ type: 'cancel', reason: 'timeout' }); } catch {}
      try { port.close(); } catch {}
    }
  }, DOWNLOAD_STREAM_TTL_MS);

  activeDownloadStreams.set(id, {
    id,
    filename: sanitizeDownloadFilename(data.filename),
    size: typeof data.size === 'number' && Number.isFinite(data.size) && data.size > 0 ? data.size : null,
    mimeType: typeof data.mimeType === 'string' && data.mimeType ? data.mimeType : 'application/octet-stream',
    port,
    timer,
  });

  port.postMessage({ type: 'ready', id });
}

function handleDownloadStreamRequest(streamId) {
  const entry = activeDownloadStreams.get(streamId);
  if (!entry) {
    return new Response('Download stream expired or unavailable', { status: 404 });
  }
  activeDownloadStreams.delete(streamId);
  clearTimeout(entry.timer);

  const { port } = entry;
  let streamClosed = false;
  const closePort = () => {
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  };

  const stream = new ReadableStream(
    {
      start(controller) {
        port.onmessage = (msgEvent) => {
          if (streamClosed) return;
          const msg = msgEvent.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'chunk') {
            const bytes = msg.data instanceof Uint8Array
              ? msg.data
              : (msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : null);
            if (bytes && bytes.byteLength > 0) {
              controller.enqueue(bytes);
            }
            return;
          }
          if (msg.type === 'end') {
            streamClosed = true;
            controller.close();
            try {
              port.postMessage({ type: 'done' });
            } catch {}
            closePort();
            return;
          }
          if (msg.type === 'error') {
            streamClosed = true;
            controller.error(new Error(typeof msg.message === 'string' ? msg.message : 'Download stream failed'));
            closePort();
          }
        };
        port.postMessage({ type: 'start', id: entry.id });
      },
      pull() {
        if (streamClosed) return;
        try {
          port.postMessage({ type: 'pull' });
        } catch {}
      },
      cancel() {
        if (streamClosed) return;
        streamClosed = true;
        try {
          port.postMessage({ type: 'cancel' });
        } catch {}
        closePort();
      },
    },
    { highWaterMark: 1 }
  );

  const headers = new Headers({
    'Content-Type': entry.mimeType,
    'Content-Disposition': `attachment; filename="${encodeURIComponent(entry.filename)}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (entry.size !== null) {
    headers.set('Content-Length', String(entry.size));
  }

  return new Response(stream, { status: 200, headers });
}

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
    } catch {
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

async function notifyShareTargetClients(payload) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') {
    return;
  }
  try {
    const clients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const client of clients) {
      if (client && typeof client.postMessage === 'function') {
        try {
          client.postMessage(payload);
        } catch {}
      }
    }
  } catch {}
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
    await notifyShareTargetClients({
      type: SHARE_TARGET_MESSAGE_TYPE,
      shareTarget: kind,
      shareError: null,
    });

    const redirectUrl = new URL(`/?share_target=${kind}`, self.location.origin).toString();
    return Response.redirect(redirectUrl, 303);
  } catch {
    await notifyShareTargetClients({
      type: SHARE_TARGET_MESSAGE_TYPE,
      shareTarget: null,
      shareError: 'storage_failed',
    });
    const errorUrl = new URL('/?share_error=storage_failed', self.location.origin).toString();
    return Response.redirect(errorUrl, 303);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.add('/'))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('message', (event) => {
  if (event.origin !== self.location.origin) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type !== 'AIRBRIDGE_SW_DOWNLOAD_REGISTER') return;
  const port = event.ports && event.ports[0];
  if (!port || typeof data.id !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(data.id)) {
    return;
  }
  registerDownloadStream(data.id, data, port);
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

function isHashedAssetRequest(request, parsedUrl) {
  return (
    request.method === 'GET' &&
    parsedUrl.origin === self.location.origin &&
    parsedUrl.pathname.startsWith('/assets/') &&
    parsedUrl.pathname.length > '/assets/'.length
  );
}

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  const parsedUrl = new URL(url);

  // Serve streamed parallel downloads directly into browser/OS Downloads manager
  if (
    event.request.method === 'GET' &&
    parsedUrl.origin === self.location.origin &&
    parsedUrl.pathname.startsWith(DOWNLOAD_STREAM_PREFIX)
  ) {
    const rawId = parsedUrl.pathname.slice(DOWNLOAD_STREAM_PREFIX.length).split('/')[0] || '';
    event.respondWith(handleDownloadStreamRequest(rawId));
    return;
  }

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
        .catch(() =>
          caches.match(event.request).then((cachedResponse) => {
            if (cachedResponse) {
              return cachedResponse;
            }
            return caches.match('/', { ignoreSearch: true });
          })
        )
    );
    return;
  }

  // Cache-first for Vite content-hashed /assets/* bundles (immutable by filename)
  if (isHashedAssetRequest(event.request, parsedUrl)) {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }
        return fetch(event.request).then((networkResponse) => {
          if (
            networkResponse &&
            networkResponse.status === 200 &&
            networkResponse.type === 'basic'
          ) {
            const responseToCache = networkResponse.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(event.request, responseToCache))
              .catch(() => {});
            if (typeof event.waitUntil === 'function') {
              event.waitUntil(cacheWrite);
            }
          }
          return networkResponse;
        });
      })
    );
    return;
  }

  // Stale-while-revalidate for non-hashed static assets (boot.js, manifest, icons)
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

