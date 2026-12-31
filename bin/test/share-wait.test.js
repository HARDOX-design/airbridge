'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');

const { waitForShareReceipts } = require('../lib/shareWait');

function createSseResponse(events) {
  const chunks = events.map(
    (payload) => `data: ${JSON.stringify(payload)}\n\n`,
  );
  return {
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          yield chunk;
        }
      },
    },
  };
}

function createJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

async function withKeepAlive(fn) {
  const timer = setInterval(() => {}, 50);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

describe('shareWait', () => {
  describe('SSE transport', () => {
    it('tracks counters with +1 fallback increments and emits onProgress even when counts do not increase', async () => {
      const progressEvents = [];
      const sseEvents = [
        // Omitted numeric counts trigger +1 fallback
        { status: 'download_started', activeDownloads: 1 },
        // Repeated download_started with same count still emits onProgress in SSE mode
        {
          status: 'download_started',
          downloadCount: 1,
          activeDownloads: 1,
        },
        // Omitted completedDownloads triggers +1 fallback
        { status: 'download_completed', activeDownloads: 0 },
        // Explicit numeric counts reach targetDownloads=2
        {
          status: 'download_started',
          downloadCount: 2,
          activeDownloads: 1,
        },
        {
          status: 'download_completed',
          downloadCount: 2,
          completedDownloads: 2,
          activeDownloads: 0,
        },
      ];

      const receipt = await waitForShareReceipts({
        baseUrl: 'http://127.0.0.1:5050',
        shareLink: { id: 'link-1', token: 'tok-1' },
        targetDownloads: 2,
        signalTarget: new EventEmitter(),
        onProgress: (ev) => progressEvents.push(ev),
        fetchImpl: async (url) => {
          assert.match(String(url), /\/api\/share\/tok-1\/events$/);
          return createSseResponse(sseEvents);
        },
      });

      assert.equal(receipt.status, 'completed');
      assert.equal(receipt.downloadCount, 2);
      assert.equal(receipt.completedDownloads, 2);
      assert.equal(receipt.targetDownloads, 2);
      assert.equal(receipt.revoked, false);

      assert.deepEqual(progressEvents, [
        {
          event: 'download_started',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
          targetDownloads: 2,
        },
        {
          event: 'download_started',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
          targetDownloads: 2,
        },
        {
          event: 'download_completed',
          downloadCount: 1,
          completedDownloads: 1,
          activeDownloads: 0,
          targetDownloads: 2,
        },
        {
          event: 'download_started',
          downloadCount: 2,
          completedDownloads: 1,
          activeDownloads: 1,
          targetDownloads: 2,
        },
        {
          event: 'download_completed',
          downloadCount: 2,
          completedDownloads: 2,
          activeDownloads: 0,
          targetDownloads: 2,
        },
      ]);
    });

    it('handles SSE terminal states: exhausted (completed vs exhausted), revoked, expired, unavailable', async () => {
      const cases = [
        {
          payload: { status: 'exhausted', completedDownloads: 1 },
          targetDownloads: 1,
          expectedStatus: 'completed',
          expectedRevoked: false,
        },
        {
          payload: { status: 'exhausted', completedDownloads: 0 },
          targetDownloads: 2,
          expectedStatus: 'exhausted',
          expectedRevoked: false,
        },
        {
          payload: { status: 'revoked' },
          targetDownloads: 1,
          expectedStatus: 'revoked',
          expectedRevoked: true,
        },
        {
          payload: { status: 'expired' },
          targetDownloads: 1,
          expectedStatus: 'expired',
          expectedRevoked: false,
        },
        {
          payload: { status: 'unavailable' },
          targetDownloads: 1,
          expectedStatus: 'unavailable',
          expectedRevoked: false,
        },
      ];

      for (const tc of cases) {
        const receipt = await waitForShareReceipts({
          baseUrl: 'http://127.0.0.1:5050',
          shareLink: { id: 'link-term', token: 'tok-term' },
          targetDownloads: tc.targetDownloads,
          signalTarget: new EventEmitter(),
          fetchImpl: async () => createSseResponse([tc.payload]),
        });

        assert.equal(receipt.status, tc.expectedStatus);
        assert.equal(receipt.revoked, tc.expectedRevoked);
      }
    });
  });

  describe('polling fallback', () => {
    it('gates onProgress on counter increases and checks completedDownloads before revoked', async () => {
      const progressEvents = [];
      const pollResponses = [
        createJsonResponse({
          status: 'active',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
        }),
        // Same counts: must NOT re-emit onProgress
        createJsonResponse({
          status: 'active',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
        }),
        // Target met alongside revoked flag: completed takes precedence in polling
        createJsonResponse({
          status: 'revoked',
          revoked: true,
          downloadCount: 1,
          completedDownloads: 1,
          activeDownloads: 0,
        }),
      ];

      let pollIdx = 0;
      const receipt = await withKeepAlive(() =>
        waitForShareReceipts({
          baseUrl: 'http://127.0.0.1:5050',
          shareLink: { id: 'link-poll-1', token: 'tok-poll-1' },
          targetDownloads: 1,
          pollIntervalMs: 5,
          signalTarget: new EventEmitter(),
          onProgress: (ev) => progressEvents.push(ev),
          fetchImpl: async (url) => {
            if (String(url).includes('/events')) {
              throw new Error('SSE unavailable');
            }
            return pollResponses[pollIdx++];
          },
        }),
      );

      assert.equal(receipt.status, 'completed');
      assert.equal(receipt.revoked, false);
      assert.equal(receipt.completedDownloads, 1);
      assert.deepEqual(progressEvents, [
        {
          event: 'download_started',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
          targetDownloads: 1,
        },
        {
          event: 'download_completed',
          downloadCount: 1,
          completedDownloads: 1,
          activeDownloads: 0,
          targetDownloads: 1,
        },
      ]);
    });

    it('keeps polling on exhausted while activeDownloads > 0 and returns exhausted once activeDownloads === 0', async () => {
      const pollResponses = [
        createJsonResponse({
          status: 'exhausted',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 1,
        }),
        createJsonResponse({
          status: 'exhausted',
          downloadCount: 1,
          completedDownloads: 0,
          activeDownloads: 0,
        }),
      ];

      let pollCalls = 0;
      const receipt = await withKeepAlive(() =>
        waitForShareReceipts({
          baseUrl: 'http://127.0.0.1:5050',
          shareLink: { id: 'link-ex', token: 'tok-ex' },
          targetDownloads: 1,
          pollIntervalMs: 5,
          signalTarget: new EventEmitter(),
          fetchImpl: async (url) => {
            if (String(url).includes('/events')) {
              throw new Error('SSE unavailable');
            }
            return pollResponses[pollCalls++];
          },
        }),
      );

      assert.equal(pollCalls, 2);
      assert.equal(receipt.status, 'exhausted');
      assert.equal(receipt.downloadCount, 1);
      assert.equal(receipt.completedDownloads, 0);
    });

    it('treats payload.revoked === true as revoked even when status is not revoked', async () => {
      const receipt = await withKeepAlive(() =>
        waitForShareReceipts({
          baseUrl: 'http://127.0.0.1:5050',
          shareLink: { id: 'link-rev', token: 'tok-rev' },
          targetDownloads: 1,
          pollIntervalMs: 5,
          signalTarget: new EventEmitter(),
          fetchImpl: async (url) => {
            if (String(url).includes('/events')) {
              throw new Error('SSE unavailable');
            }
            return createJsonResponse(
              {
                status: 'active',
                revoked: true,
                downloadCount: 0,
                completedDownloads: 0,
                activeDownloads: 0,
              },
              410,
            );
          },
        }),
      );

      assert.equal(receipt.status, 'revoked');
      assert.equal(receipt.revoked, true);
    });

    it('handles polling expired and unavailable terminal states', async () => {
      for (const status of ['expired', 'unavailable']) {
        const receipt = await withKeepAlive(() =>
          waitForShareReceipts({
            baseUrl: 'http://127.0.0.1:5050',
            shareLink: { id: `link-${status}`, token: `tok-${status}` },
            targetDownloads: 1,
            pollIntervalMs: 5,
            signalTarget: new EventEmitter(),
            fetchImpl: async (url) => {
              if (String(url).includes('/events')) {
                throw new Error('SSE unavailable');
              }
              return createJsonResponse({ status });
            },
          }),
        );

        assert.equal(receipt.status, status);
        assert.equal(receipt.revoked, false);
      }
    });
  });

  describe('signal handling', () => {
    it('aborts on SIGTERM, revokes ephemeral link, ignores duplicate signals, and removes listeners', async () => {
      const signalTarget = new EventEmitter();
      const abortCalls = [];
      let deleteRequests = 0;

      const waitPromise = waitForShareReceipts({
        baseUrl: 'http://127.0.0.1:5050',
        shareLink: { id: 'link-sig', token: 'tok-sig' },
        pin: '1234',
        targetDownloads: 1,
        ephemeral: true,
        pollIntervalMs: 50,
        signalTarget,
        onAbort: (info) => abortCalls.push(info),
        fetchImpl: async (url, init) => {
          if (init && init.method === 'DELETE') {
            deleteRequests += 1;
            assert.match(String(url), /\/api\/share-links\/link-sig$/);
            assert.equal(init.headers['X-AirBridge-Pin'], '1234');
            return { ok: true, status: 200 };
          }
          // Block SSE until signal aborts
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          });
        },
      });

      // Listeners should be attached while waiting
      assert.equal(signalTarget.listenerCount('SIGINT'), 1);
      assert.equal(signalTarget.listenerCount('SIGTERM'), 1);

      signalTarget.emit('SIGTERM');
      // Duplicate/subsequent signal must not override SIGTERM
      signalTarget.emit('SIGINT');

      const receipt = await waitPromise;
      assert.equal(receipt.status, 'aborted');
      assert.equal(receipt.signal, 'SIGTERM');
      assert.equal(receipt.revoked, true);
      assert.equal(deleteRequests, 1);
      assert.deepEqual(abortCalls, [{ signal: 'SIGTERM', revoked: true }]);

      // Listeners must be removed cleanly in finally
      assert.equal(signalTarget.listenerCount('SIGINT'), 0);
      assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
    });
  });
});
