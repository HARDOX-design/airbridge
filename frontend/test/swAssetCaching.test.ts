import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const SW_PATH = path.resolve(
  new URL('../public/sw.js', import.meta.url).pathname,
);
const SW_SOURCE = fs.readFileSync(SW_PATH, 'utf8');

interface MockResponse {
  status: number;
  type: string;
  body: string;
  headers: Map<string, string>;
  clone(): MockResponse;
}

interface MockRequest {
  url: string;
  method: string;
  mode: string;
}

interface CacheMatchOptions {
  ignoreSearch?: boolean;
}

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  request: MockRequest;
  respondWith(responsePromise: Promise<MockResponse | undefined> | MockResponse): void;
}

function makeMockResponse(
  body: string,
  options: { status?: number; type?: string; headers?: Record<string, string> } = {},
): MockResponse {
  const status = options.status ?? 200;
  const type = options.type ?? 'basic';
  const headers = new Map(Object.entries(options.headers ?? {}));
  return {
    status,
    type,
    body,
    headers,
    clone() {
      return makeMockResponse(body, {
        status,
        type,
        headers: Object.fromEntries(headers.entries()),
      });
    },
  };
}

function createSwHarness(options: {
  origin?: string;
  networkHandler?: (req: MockRequest) => Promise<MockResponse>;
} = {}) {
  const origin = options.origin ?? 'http://127.0.0.1:5050';
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const cacheStore = new Map<string, MockResponse>();
  const fetchCalls: string[] = [];
  const cachePutCalls: string[] = [];
  const cacheMatchCalls: string[] = [];
  const openedCaches: string[] = [];
  let skipWaitingCalls = 0;

  const normalizeUrl = (request: MockRequest | string): string => {
    const raw = typeof request === 'string' ? request : request.url;
    return new URL(raw, origin).toString();
  };

  const matchInStore = (
    request: MockRequest | string,
    matchOptions?: CacheMatchOptions,
  ): MockResponse | undefined => {
    const targetUrl = new URL(normalizeUrl(request), origin);
    if (!matchOptions?.ignoreSearch) {
      return cacheStore.get(targetUrl.toString());
    }
    for (const [storedKey, storedResponse] of cacheStore.entries()) {
      const storedUrl = new URL(storedKey, origin);
      if (
        storedUrl.origin === targetUrl.origin &&
        storedUrl.pathname === targetUrl.pathname
      ) {
        return storedResponse;
      }
    }
    return undefined;
  };

  const fetchMock = async (request: MockRequest | string): Promise<MockResponse> => {
    const req: MockRequest =
      typeof request === 'string'
        ? { url: normalizeUrl(request), method: 'GET', mode: 'cors' }
        : { ...request, url: normalizeUrl(request) };
    fetchCalls.push(req.url);
    if (options.networkHandler) {
      return options.networkHandler(req);
    }
    return makeMockResponse(`network:${req.url}`, { status: 200, type: 'basic' });
  };

  const cacheObj = {
    async put(request: MockRequest | string, response: MockResponse) {
      const key = normalizeUrl(request);
      cachePutCalls.push(key);
      cacheStore.set(key, response);
    },
    async add(request: MockRequest | string) {
      const key = normalizeUrl(request);
      const response = await fetchMock(key);
      if (!response || response.status < 200 || response.status >= 300) {
        throw new TypeError(`Request failed with status ${response?.status ?? 'unknown'}`);
      }
      await cacheObj.put(key, response);
    },
    async addAll(requests: Array<MockRequest | string>) {
      const entries = await Promise.all(
        requests.map(async (request) => {
          const key = normalizeUrl(request);
          const response = await fetchMock(key);
          if (!response || response.status < 200 || response.status >= 300) {
            throw new TypeError(`Request failed with status ${response?.status ?? 'unknown'}`);
          }
          return [key, response] as const;
        }),
      );
      for (const [key, response] of entries) {
        await cacheObj.put(key, response);
      }
    },
    async match(request: MockRequest | string, matchOptions?: CacheMatchOptions) {
      return matchInStore(request, matchOptions);
    },
  };

  const cachesMock = {
    async match(request: MockRequest | string, matchOptions?: CacheMatchOptions) {
      const key = normalizeUrl(request);
      cacheMatchCalls.push(key);
      return matchInStore(request, matchOptions);
    },
    async open(name: string) {
      openedCaches.push(name);
      return cacheObj;
    },
    async keys() {
      return ['airbridge-cache-v5'];
    },
    async delete(_name: string) {
      return true;
    },
  };

  const selfMock: Record<string, unknown> = {
    location: { origin },
    skipWaiting: () => {
      skipWaitingCalls += 1;
      return Promise.resolve();
    },
    clients: { claim: () => Promise.resolve() },
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const sandbox = {
    self: selfMock,
    caches: cachesMock,
    fetch: fetchMock,
    URL,
    Response,
    Headers,
    ReadableStream,
    setTimeout,
    clearTimeout,
    Map,
    Promise,
  };

  vm.runInNewContext(SW_SOURCE, sandbox, { filename: 'sw.js' });

  async function dispatchFetch(
    request: Partial<MockRequest> & { url: string },
  ): Promise<{ intercepted: boolean; response: MockResponse | undefined }> {
    const fullRequest: MockRequest = {
      url: request.url,
      method: request.method ?? 'GET',
      mode: request.mode ?? 'no-cors',
    };
    let responsePromise: Promise<MockResponse | undefined> | MockResponse | undefined;
    let intercepted = false;
    const waitUntilPromises: Array<Promise<unknown>> = [];

    const event: FetchEventLike = {
      request: fullRequest,
      respondWith(promiseOrResponse) {
        intercepted = true;
        responsePromise = promiseOrResponse;
      },
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    };

    const handlers = listeners.get('fetch') ?? [];
    for (const handler of handlers) {
      handler(event);
    }

    const response = intercepted ? await responsePromise : undefined;
    // Allow background microtasks / waitUntil cache writes to settle
    await Promise.allSettled(waitUntilPromises);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { intercepted, response };
  }

  async function dispatchInstall(): Promise<void> {
    const waitUntilPromises: Array<Promise<unknown>> = [];
    const event: ExtendableEventLike = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    };
    const handlers = listeners.get('install') ?? [];
    for (const handler of handlers) {
      handler(event);
    }
    await Promise.all(waitUntilPromises);
  }

  return {
    origin,
    cacheStore,
    fetchCalls,
    cachePutCalls,
    cacheMatchCalls,
    openedCaches,
    getSkipWaitingCalls: () => skipWaitingCalls,
    dispatchInstall,
    dispatchFetch,
  };
}

describe('Service Worker hashed asset caching strategy', () => {
  it('serves a warm-cache replay of 52 /assets/* bundles with 0 network fetches and 0 cache.put writes', async () => {
    const sw = createSwHarness();
    const assetUrls = Array.from({ length: 52 }, (_, i) => {
      const ext = i === 0 ? 'css' : 'js';
      return `${sw.origin}/assets/chunk-${String(i).padStart(2, '0')}-Ab12Cd34.${ext}`;
    });

    for (const url of assetUrls) {
      sw.cacheStore.set(url, makeMockResponse(`cached:${url}`, { status: 200, type: 'basic' }));
    }

    let cacheHits = 0;
    for (const url of assetUrls) {
      const { intercepted, response } = await sw.dispatchFetch({ url });
      assert.equal(intercepted, true);
      assert.equal(response?.body, `cached:${url}`);
      cacheHits += 1;
    }

    assert.equal(cacheHits, 52);
    assert.equal(sw.fetchCalls.length, 0, 'warm /assets/* hits must not trigger network fetches');
    assert.equal(sw.cachePutCalls.length, 0, 'warm /assets/* hits must not re-write Cache Storage');
  });

  it('fetches once on cold cache for /assets/*, caches 200 basic responses, and serves subsequent requests from cache', async () => {
    const sw = createSwHarness();
    const assetUrl = `${sw.origin}/assets/index-DeadBeef.js`;

    const first = await sw.dispatchFetch({ url: assetUrl });
    assert.equal(first.intercepted, true);
    assert.equal(first.response?.status, 200);
    assert.equal(first.response?.body, `network:${assetUrl}`);
    assert.equal(sw.fetchCalls.length, 1);
    assert.equal(sw.cachePutCalls.length, 1);
    assert.equal(sw.cacheStore.has(assetUrl), true);

    const second = await sw.dispatchFetch({ url: assetUrl });
    assert.equal(second.intercepted, true);
    assert.equal(second.response?.body, `network:${assetUrl}`);
    assert.equal(sw.fetchCalls.length, 1, 'second request must be served from cache without fetching');
    assert.equal(sw.cachePutCalls.length, 1, 'second request must not re-write Cache Storage');
  });

  it('does not cache non-200 or non-basic responses for /assets/*', async () => {
    const sw = createSwHarness({
      networkHandler: async (req) => {
        if (req.url.includes('missing')) {
          return makeMockResponse('Not Found', { status: 404, type: 'basic' });
        }
        return makeMockResponse('opaque', { status: 200, type: 'opaque' });
      },
    });

    const missingUrl = `${sw.origin}/assets/missing-12345678.js`;
    const missingRes = await sw.dispatchFetch({ url: missingUrl });
    assert.equal(missingRes.response?.status, 404);
    assert.equal(sw.cachePutCalls.length, 0);
    assert.equal(sw.cacheStore.has(missingUrl), false);

    const opaqueUrl = `${sw.origin}/assets/opaque-12345678.js`;
    const opaqueRes = await sw.dispatchFetch({ url: opaqueUrl });
    assert.equal(opaqueRes.response?.type, 'opaque');
    assert.equal(sw.cachePutCalls.length, 0);
    assert.equal(sw.cacheStore.has(opaqueUrl), false);
  });

  it('preserves stale-while-revalidate for non-hashed static assets', async () => {
    const sw = createSwHarness();
    const unhashedPaths = [
      '/boot.js',
      '/manifest.webmanifest',
      '/favicon.svg',
      '/icon-192.png',
      '/icon-512.png',
    ];

    for (const pathname of unhashedPaths) {
      const url = `${sw.origin}${pathname}`;
      sw.cacheStore.set(url, makeMockResponse(`stale:${pathname}`, { status: 200, type: 'basic' }));
    }

    for (const pathname of unhashedPaths) {
      const url = `${sw.origin}${pathname}`;
      const { intercepted, response } = await sw.dispatchFetch({ url });
      assert.equal(intercepted, true);
      assert.equal(response?.body, `stale:${pathname}`);
    }

    assert.equal(
      sw.fetchCalls.length,
      unhashedPaths.length,
      'unhashed static assets must still revalidate in the background',
    );
    assert.equal(
      sw.cachePutCalls.length,
      unhashedPaths.length,
      'unhashed static assets must refresh Cache Storage on revalidation',
    );
  });

  it('keeps network-first with offline cache fallback for HTML navigations', async () => {
    let offline = false;
    const sw = createSwHarness({
      networkHandler: async (req) => {
        if (offline) {
          throw new Error('offline');
        }
        return makeMockResponse(`fresh-html:${req.url}`, { status: 200, type: 'basic' });
      },
    });

    const navUrl = `${sw.origin}/`;
    sw.cacheStore.set(navUrl, makeMockResponse('stale-html', { status: 200, type: 'basic' }));

    const onlineRes = await sw.dispatchFetch({ url: navUrl, mode: 'navigate' });
    assert.equal(onlineRes.intercepted, true);
    assert.equal(onlineRes.response?.body, `fresh-html:${navUrl}`);
    assert.equal(sw.fetchCalls.length, 1);

    offline = true;
    const offlineRes = await sw.dispatchFetch({ url: navUrl, mode: 'navigate' });
    assert.equal(offlineRes.intercepted, true);
    assert.equal(offlineRes.response?.body, `fresh-html:${navUrl}`);
  });

  it('preserves network bypasses for /api/, /ws, and POST requests', async () => {
    const sw = createSwHarness();

    const apiRes = await sw.dispatchFetch({ url: `${sw.origin}/api/status` });
    assert.equal(apiRes.intercepted, false);

    const wsRes = await sw.dispatchFetch({ url: `${sw.origin}/ws` });
    assert.equal(wsRes.intercepted, false);

    const postRes = await sw.dispatchFetch({
      url: `${sw.origin}/assets/index-DeadBeef.js`,
      method: 'POST',
    });
    assert.equal(postRes.intercepted, false);
    assert.equal(sw.fetchCalls.length, 0);
  });

  it('precaches / into CACHE_NAME during install and calls skipWaiting', async () => {
    const sw = createSwHarness({
      networkHandler: async (req) => makeMockResponse(`shell:${req.url}`, { status: 200, type: 'basic' }),
    });

    await sw.dispatchInstall();

    assert.deepEqual(sw.openedCaches, ['airbridge-cache-v5']);
    assert.deepEqual(sw.fetchCalls, [`${sw.origin}/`]);
    assert.equal(sw.cacheStore.get(`${sw.origin}/`)?.body, `shell:${sw.origin}/`);
    assert.equal(sw.getSkipWaitingCalls(), 1);
  });

  it('rejects install cleanly without calling skipWaiting when precaching / fails', async () => {
    const sw = createSwHarness({
      networkHandler: async () => {
        throw new Error('offline during update');
      },
    });

    await assert.rejects(() => sw.dispatchInstall(), /offline during update/);
    assert.equal(sw.cacheStore.has(`${sw.origin}/`), false);
    assert.equal(sw.getSkipWaitingCalls(), 0);
  });

  it('falls back to the precached / app shell for offline share-target navigations', async () => {
    let offline = false;
    const sw = createSwHarness({
      networkHandler: async (req) => {
        if (offline) {
          throw new Error('offline');
        }
        return makeMockResponse(`precached-shell:${req.url}`, { status: 200, type: 'basic' });
      },
    });

    await sw.dispatchInstall();
    offline = true;

    const shareRedirectPaths = [
      '/?share_target=files',
      '/?share_target=text',
      '/?share_error=storage_failed',
    ];

    for (const sharePath of shareRedirectPaths) {
      const { intercepted, response } = await sw.dispatchFetch({
        url: `${sw.origin}${sharePath}`,
        mode: 'navigate',
      });
      assert.equal(intercepted, true, `expected ${sharePath} navigation to be intercepted`);
      assert.equal(response?.status, 200, `expected 200 cached shell for ${sharePath}`);
      assert.equal(
        response?.body,
        `precached-shell:${sw.origin}/`,
        `expected cached / shell for ${sharePath}`,
      );
    }
  });

  it('prefers an exact cached navigation response over the / fallback when offline', async () => {
    const sw = createSwHarness({
      networkHandler: async () => {
        throw new Error('offline');
      },
    });

    sw.cacheStore.set(`${sw.origin}/`, makeMockResponse('root-shell', { status: 200, type: 'basic' }));
    sw.cacheStore.set(
      `${sw.origin}/?share_target=files`,
      makeMockResponse('exact-share-files', { status: 200, type: 'basic' }),
    );

    const exactRes = await sw.dispatchFetch({
      url: `${sw.origin}/?share_target=files`,
      mode: 'navigate',
    });
    assert.equal(exactRes.intercepted, true);
    assert.equal(exactRes.response?.body, 'exact-share-files');

    const fallbackRes = await sw.dispatchFetch({
      url: `${sw.origin}/?share_target=text`,
      mode: 'navigate',
    });
    assert.equal(fallbackRes.intercepted, true);
    assert.equal(fallbackRes.response?.body, 'root-shell');
  });
});
