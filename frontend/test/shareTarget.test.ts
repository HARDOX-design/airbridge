import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import vm from 'node:vm';
import {
  SHARE_TARGET_SW_MESSAGE_TYPE,
  consumeStagedShares,
  formatSharedText,
  parseServiceWorkerShareMessage,
  parseShareQueryParams,
  readAndClearShareQueryParams,
  type StagedShareRecord,
} from '../src/utils/shareTarget.ts';

const SW_PATH = path.resolve(
  new URL('../public/sw.js', import.meta.url).pathname,
);
const SW_SOURCE = fs.readFileSync(SW_PATH, 'utf8');

function createMockIndexedDb(options: { failWrite?: boolean } = {}) {
  const storeMap = new Map<string, StagedShareRecord>();
  let closedCount = 0;

  const indexedDBMock = {
    open(_name: string, _version: number) {
      const request: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      const db = {
        objectStoreNames: {
          contains: (storeName: string) => storeName === 'pending-shares',
        },
        createObjectStore: () => ({}),
        close: () => {
          closedCount += 1;
        },
        transaction(_storeName: string, _mode: string) {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              getAll() {
                const req: Record<string, unknown> = {
                  result: null,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  req.result = Array.from(storeMap.values());
                  if (typeof req.onsuccess === 'function') {
                    req.onsuccess();
                  }
                  queueMicrotask(() => {
                    if (typeof tx.oncomplete === 'function') {
                      tx.oncomplete();
                    }
                  });
                });
                return req;
              },
              put(record: StagedShareRecord) {
                if (options.failWrite) {
                  queueMicrotask(() => {
                    tx.error = new Error('QuotaExceededError');
                    if (typeof tx.onerror === 'function') {
                      tx.onerror();
                    }
                  });
                  return;
                }
                storeMap.set(record.id, record);
                queueMicrotask(() => {
                  if (typeof tx.oncomplete === 'function') {
                    tx.oncomplete();
                  }
                });
              },
              delete(id: string) {
                storeMap.delete(id);
              },
              openCursor() {
                const entries = Array.from(storeMap.entries());
                let index = 0;
                const req: Record<string, unknown> = {
                  result: null,
                  onsuccess: null,
                };
                const step = () => {
                  if (index >= entries.length) {
                    req.result = null;
                    if (typeof req.onsuccess === 'function') {
                      req.onsuccess();
                    }
                    queueMicrotask(() => {
                      if (typeof tx.oncomplete === 'function') {
                        tx.oncomplete();
                      }
                    });
                    return;
                  }
                  const [key, value] = entries[index++];
                  req.result = {
                    value,
                    delete() {
                      storeMap.delete(key);
                    },
                    continue() {
                      queueMicrotask(step);
                    },
                  };
                  if (typeof req.onsuccess === 'function') {
                    req.onsuccess();
                  }
                };
                queueMicrotask(step);
                return req;
              },
            }),
          };
          return tx;
        },
      };

      queueMicrotask(() => {
        request.result = db;
        if (typeof request.onsuccess === 'function') {
          request.onsuccess();
        }
      });

      return request;
    },
  };

  return {
    indexedDBMock,
    storeMap,
    getClosedCount: () => closedCount,
  };
}

describe('shareTarget utilities', () => {
  const originalWindow = globalThis.window;
  const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = originalWindow;
    if (originalIndexedDB) {
      Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  });

  it('parses share_target and share_error from launchParams.targetURL strings and URL objects', () => {
    assert.deepEqual(
      parseShareQueryParams('https://192.168.1.10:5443/?share_target=files'),
      { shareTarget: 'files', shareError: null },
    );
    assert.deepEqual(
      parseShareQueryParams('https://192.168.1.10:5443/?share_target=text&foo=bar#clipboard'),
      { shareTarget: 'text', shareError: null },
    );
    assert.deepEqual(
      parseShareQueryParams('/?share_error=storage_failed', 'https://192.168.1.10:5443'),
      { shareTarget: null, shareError: 'storage_failed' },
    );
    assert.deepEqual(
      parseShareQueryParams(new URL('https://192.168.1.10:5443/?share_target=unknown&share_error=')),
      { shareTarget: null, shareError: null },
    );
    assert.deepEqual(parseShareQueryParams(undefined), { shareTarget: null, shareError: null });
    assert.deepEqual(parseShareQueryParams(''), { shareTarget: null, shareError: null });
  });

  it('readAndClearShareQueryParams removes only share params while preserving other query params and hash', () => {
    let replacedUrl = '';
    (globalThis as Record<string, unknown>).window = {
      location: {
        href: 'https://airbridge.local/?room=main&share_target=files&share_error=storage_failed#files',
        origin: 'https://airbridge.local',
      },
      history: {
        replaceState(_data: unknown, _title: string, url: string) {
          replacedUrl = url;
        },
      },
    };

    const parsed = readAndClearShareQueryParams();
    assert.deepEqual(parsed, { shareTarget: 'files', shareError: 'storage_failed' });
    assert.equal(replacedUrl, '/?room=main#files');
  });

  it('validates Service Worker share messages by origin or active controller identity', () => {
    const controller = { scriptURL: 'https://airbridge.local/sw.js' };

    // Valid same-origin message
    assert.deepEqual(
      parseServiceWorkerShareMessage(
        {
          origin: 'https://airbridge.local',
          source: controller,
          data: { type: SHARE_TARGET_SW_MESSAGE_TYPE, shareTarget: 'files', shareError: null },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      { shareTarget: 'files', shareError: null },
    );

    // Valid message with empty origin when event.source strictly matches controller
    assert.deepEqual(
      parseServiceWorkerShareMessage(
        {
          origin: '',
          source: controller,
          data: { type: SHARE_TARGET_SW_MESSAGE_TYPE, shareTarget: null, shareError: 'storage_failed' },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      { shareTarget: null, shareError: 'storage_failed' },
    );

    // Rejects cross-origin message
    assert.equal(
      parseServiceWorkerShareMessage(
        {
          origin: 'https://evil.example',
          source: controller,
          data: { type: SHARE_TARGET_SW_MESSAGE_TYPE, shareTarget: 'text', shareError: null },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      null,
    );

    // Rejects empty-origin message when source does not match controller
    assert.equal(
      parseServiceWorkerShareMessage(
        {
          origin: '',
          source: { scriptURL: 'https://airbridge.local/other.js' },
          data: { type: SHARE_TARGET_SW_MESSAGE_TYPE, shareTarget: 'text', shareError: null },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      null,
    );

    // Rejects unrelated message types or empty payloads
    assert.equal(
      parseServiceWorkerShareMessage(
        {
          origin: 'https://airbridge.local',
          source: controller,
          data: { type: 'OTHER_MESSAGE', shareTarget: 'files' },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      null,
    );
    assert.equal(
      parseServiceWorkerShareMessage(
        {
          origin: 'https://airbridge.local',
          source: controller,
          data: { type: SHARE_TARGET_SW_MESSAGE_TYPE, shareTarget: 'invalid', shareError: '' },
        },
        { expectedOrigin: 'https://airbridge.local', controller },
      ),
      null,
    );
  });

  it('consumeStagedShares atomically reads valid records, prunes expired ones, and is idempotent on repeat calls', async () => {
    const { indexedDBMock, storeMap, getClosedCount } = createMockIndexedDb();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: indexedDBMock,
      configurable: true,
      writable: true,
    });

    const now = Date.now();
    storeMap.set('expired_1', {
      id: 'expired_1',
      kind: 'text',
      createdAt: now - 20 * 60_000,
      expiresAt: now - 5 * 60_000,
      text: 'stale note',
    });
    storeMap.set('valid_2', {
      id: 'valid_2',
      kind: 'text',
      createdAt: now - 1000,
      expiresAt: now + 10 * 60_000,
      text: 'second',
    });
    storeMap.set('valid_1', {
      id: 'valid_1',
      kind: 'text',
      createdAt: now - 2000,
      expiresAt: now + 10 * 60_000,
      title: 'Hello',
      text: 'first',
      url: 'https://example.com',
    });

    const firstPass = await consumeStagedShares();
    assert.equal(firstPass.length, 2);
    assert.equal(firstPass[0].id, 'valid_1');
    assert.equal(firstPass[1].id, 'valid_2');
    assert.equal(formatSharedText(firstPass[0]), 'Hello\nfirst\nhttps://example.com');
    assert.equal(storeMap.size, 0, 'all consumed and expired records must be deleted');
    assert.equal(getClosedCount(), 1);

    // Duplicate trigger (e.g. both launchQueue and SW postMessage) sees empty store
    const secondPass = await consumeStagedShares();
    assert.deepEqual(secondPass, []);
  });
});

describe('Service Worker handleShareTarget client notifications', () => {
  function createSwShareHarness(options: { failWrite?: boolean } = {}) {
    const origin = 'https://192.168.1.50:5443';
    const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    const postedMessages: Array<{ clientId: string; payload: unknown }> = [];
    const matchAllCalls: Array<unknown> = [];
    const idb = createMockIndexedDb({ failWrite: options.failWrite });

    const windowClients = [
      {
        id: 'win-1',
        postMessage(payload: unknown) {
          postedMessages.push({ clientId: 'win-1', payload: structuredClone(payload) });
        },
      },
      {
        id: 'win-2',
        postMessage(payload: unknown) {
          postedMessages.push({ clientId: 'win-2', payload: structuredClone(payload) });
        },
      },
    ];

    const selfMock = {
      location: { origin },
      skipWaiting: () => Promise.resolve(),
      clients: {
        claim: () => Promise.resolve(),
        matchAll: async (opts: unknown) => {
          matchAllCalls.push(structuredClone(opts));
          return windowClients;
        },
      },
      addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const sandbox = {
      self: selfMock,
      indexedDB: idb.indexedDBMock,
      caches: {
        match: async () => undefined,
        open: async () => ({ put: async () => {} }),
        keys: async () => [],
        delete: async () => true,
      },
      fetch: async () => new Response('ok'),
      URL,
      Response,
      Headers,
      File,
      ReadableStream,
      setTimeout,
      clearTimeout,
      Map,
      Promise,
    };

    vm.runInNewContext(SW_SOURCE, sandbox, { filename: 'sw.js' });

    async function postShareTarget(formData: FormData): Promise<Response> {
      let responsePromise: Promise<Response> | Response | undefined;
      const event = {
        request: {
          url: `${origin}/share-target`,
          method: 'POST',
          mode: 'navigate',
          formData: async () => formData,
        },
        respondWith(p: Promise<Response> | Response) {
          responsePromise = p;
        },
        waitUntil() {},
      };
      for (const fn of listeners.get('fetch') ?? []) {
        fn(event);
      }
      assert.ok(responsePromise, 'Expected sw.js fetch listener to intercept POST /share-target');
      return await responsePromise;
    }

    return { origin, idb, postedMessages, matchAllCalls, postShareTarget };
  }

  it('notifies open window clients after staging a text share and returns 303 redirect', async () => {
    const sw = createSwShareHarness();
    const formData = new FormData();
    formData.set('title', 'Shared Link');
    formData.set('url', 'https://airbridge.local/docs');

    const response = await sw.postShareTarget(formData);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `${sw.origin}/?share_target=text`);
    assert.equal(sw.idb.storeMap.size, 1);
    assert.deepEqual(sw.matchAllCalls, [{ type: 'window', includeUncontrolled: true }]);
    assert.deepEqual(sw.postedMessages, [
      {
        clientId: 'win-1',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: 'text',
          shareError: null,
        },
      },
      {
        clientId: 'win-2',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: 'text',
          shareError: null,
        },
      },
    ]);
  });

  it('notifies open window clients after staging shared files and returns 303 redirect', async () => {
    const sw = createSwShareHarness();
    const formData = new FormData();
    formData.append('files', new File(['hello'], 'photo.png', { type: 'image/png' }));

    const response = await sw.postShareTarget(formData);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `${sw.origin}/?share_target=files`);
    assert.equal(sw.idb.storeMap.size, 1);
    assert.deepEqual(sw.postedMessages, [
      {
        clientId: 'win-1',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: 'files',
          shareError: null,
        },
      },
      {
        clientId: 'win-2',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: 'files',
          shareError: null,
        },
      },
    ]);
  });

  it('notifies open window clients with storage_failed when IndexedDB staging fails', async () => {
    const sw = createSwShareHarness({ failWrite: true });
    const formData = new FormData();
    formData.set('text', 'will fail to persist');

    const response = await sw.postShareTarget(formData);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `${sw.origin}/?share_error=storage_failed`);
    assert.equal(sw.idb.storeMap.size, 0);
    assert.deepEqual(sw.postedMessages, [
      {
        clientId: 'win-1',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: null,
          shareError: 'storage_failed',
        },
      },
      {
        clientId: 'win-2',
        payload: {
          type: SHARE_TARGET_SW_MESSAGE_TYPE,
          shareTarget: null,
          shareError: 'storage_failed',
        },
      },
    ]);
  });
});
