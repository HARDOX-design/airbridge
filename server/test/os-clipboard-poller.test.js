const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createOsClipboardPoller } = require('../lib/osClipboardPoller');

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  const clearedIds = [];
  let unrefCount = 0;

  function setTimeoutFn(fn, delay) {
    const id = nextId++;
    const handle = {
      id,
      unref() {
        unrefCount++;
      },
    };
    tasks.set(id, { id, runAt: now + delay, fn, delay });
    return handle;
  }

  function clearTimeoutFn(handle) {
    if (handle && tasks.has(handle.id)) {
      tasks.delete(handle.id);
      clearedIds.push(handle.id);
    }
  }

  async function flushMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i++) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let nextTask = null;
      for (const task of tasks.values()) {
        if (
          task.runAt <= target &&
          (!nextTask || task.runAt < nextTask.runAt)
        ) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      now = nextTask.runAt;
      tasks.delete(nextTask.id);
      nextTask.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    flushMicrotasks,
    getNow: () => now,
    getPendingCount: () => tasks.size,
    getClearedIds: () => clearedIds,
    getUnrefCount: () => unrefCount,
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('OS Clipboard Poller', () => {
  it('serializes slow 1200ms reads over 4600ms with 2 spawns and 0 overlaps', async () => {
    const timers = createFakeTimers();
    let inFlight = 0;
    let maxConcurrent = 0;
    let spawns = 0;
    let overlaps = 0;
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () =>
        new Promise((resolve) => {
          spawns++;
          inFlight++;
          if (inFlight > 1) overlaps++;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          timers.setTimeoutFn(() => {
            inFlight--;
            resolve(`clip-${spawns}`);
          }, 1200);
        }),
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => {
          recorded.push(item);
        },
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getHostName: () => 'TestHost',
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    // Run for 4600 ms:
    // t=900: spawn 1 (900..2100), schedules next for 3000
    // t=3000: spawn 2 (3000..4200), schedules next for 5100
    // t=4600: stop
    await timers.advanceBy(4600);
    poller.stop();

    assert.equal(spawns, 2);
    assert.equal(overlaps, 0);
    assert.equal(maxConcurrent, 1);
    assert.equal(recorded.length, 2);
    assert.equal(broadcasts.length, 2);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('waits for startup seed to settle before scheduling the first 900ms poll and calls unref()', async () => {
    const timers = createFakeTimers();
    const seedDeferred = createDeferred();
    let readCalls = 0;
    let lastSyncedOsClip = '';
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => {
        readCalls++;
        if (readCalls === 1) return seedDeferred.promise;
        return Promise.resolve('initial-host-clip');
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => {
        lastSyncedOsClip = t;
      },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const startPromise = poller.start();
    await timers.flushMicrotasks();

    // Seed is still in flight: no timer should be scheduled yet
    assert.equal(readCalls, 1);
    assert.equal(timers.getPendingCount(), 0);

    // Advance 2000ms while seed is still pending: still no overlapping poll
    await timers.advanceBy(2000);
    assert.equal(readCalls, 1);
    assert.equal(timers.getPendingCount(), 0);

    // Resolve seed
    seedDeferred.resolve('initial-host-clip');
    await startPromise;

    assert.equal(lastSyncedOsClip, 'initial-host-clip');
    assert.equal(timers.getPendingCount(), 1);
    assert.ok(timers.getUnrefCount() >= 1);

    // First poll fires 900ms after seed settled, reads same text, does not broadcast
    await timers.advanceBy(900);
    assert.equal(readCalls, 2);
    assert.equal(broadcasts.length, 0);

    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
  });

  it('produces 0 spawns over 4600ms when allowClipboard is false', async () => {
    const timers = createFakeTimers();
    let spawns = 0;

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        spawns++;
        return 'secret';
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: false } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await poller.start();
    await timers.advanceBy(4600);
    poller.stop();

    assert.equal(spawns, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('skips spawning when connectedClients.size is 0 and resumes when a client connects', async () => {
    const timers = createFakeTimers();
    const clients = new Set();
    let spawns = 0;
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        spawns++;
        return 'hello-client';
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: clients,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(3600);
    assert.equal(spawns, 0);
    assert.equal(broadcasts.length, 0);

    clients.add('client-1');
    await timers.advanceBy(900);
    assert.equal(spawns, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.text, 'hello-client');

    poller.stop();
  });

  it('skips updating lastSyncedOsClip, recording, and broadcasting if allowClipboard is disabled mid-read', async () => {
    const timers = createFakeTimers();
    let allowClipboard = true;
    let lastSyncedOsClip = 'old';
    const readDeferred = createDeferred();
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => readDeferred.promise,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => {
        lastSyncedOsClip = t;
      },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    // Disable clipboard sync while readOsClipboard() is still pending
    allowClipboard = false;
    readDeferred.resolve('sensitive-clipboard-text');
    await timers.flushMicrotasks();

    assert.equal(lastSyncedOsClip, 'old');
    assert.equal(recorded.length, 0);
    assert.equal(broadcasts.length, 0);
    // Poller remains active and schedules next check
    assert.equal(timers.getPendingCount(), 1);

    poller.stop();
  });

  it('prevents updates, broadcasts, and timer rescheduling when stopped mid-read', async () => {
    const timers = createFakeTimers();
    let lastSyncedOsClip = 'old';
    const readDeferred = createDeferred();
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => readDeferred.promise,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => {
        lastSyncedOsClip = t;
      },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    poller.stop();
    readDeferred.resolve('after-shutdown');
    await timers.flushMicrotasks();

    assert.equal(lastSyncedOsClip, 'old');
    assert.equal(recorded.length, 0);
    assert.equal(broadcasts.length, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('prevents broadcast and timer rescheduling when stopped while recordClipboardItem is pending', async () => {
    const timers = createFakeTimers();
    const recordDeferred = createDeferred();
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => 'https://example.com',
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: () => recordDeferred.promise,
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    poller.stop();
    recordDeferred.resolve();
    await timers.flushMicrotasks();

    assert.equal(broadcasts.length, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('clears pending timer on stop() when idle and preserves payload format and echo suppression', async () => {
    const timers = createFakeTimers();
    let lastSyncedOsClip = '';
    let currentOsClip = 'https://airbridge.local/test';
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => currentOsClip,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => {
        lastSyncedOsClip = t;
      },
      getHostName: () => 'MacBookPro',
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    assert.equal(recorded.length, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].type, 'clipboard_sync');
    assert.equal(broadcasts[0].payload.text, 'https://airbridge.local/test');
    assert.equal(broadcasts[0].payload.from, 'MacBookPro');
    assert.equal(broadcasts[0].payload.isUrl, true);
    assert.equal(broadcasts[0].payload.isPhone, false);
    assert.ok(broadcasts[0].payload.id.startsWith('clip_'));
    assert.equal(typeof broadcasts[0].payload.timestamp, 'number');

    // Simulate incoming remote client clipboard_sync updating lastSyncedOsClip
    currentOsClip = '+1 555-123-4567';
    lastSyncedOsClip = '+1 555-123-4567';
    await timers.advanceBy(900);
    assert.equal(broadcasts.length, 1);

    // Stop while idle timer is pending
    assert.equal(timers.getPendingCount(), 1);
    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
    assert.equal(timers.getClearedIds().length, 1);
  });

  it('starts watcher lazily, records 0 idle spawns over 60s, and stops cleanly with 0 pending timers', async () => {
    const timers = createFakeTimers();
    const clients = new Set();
    let allowClipboard = true;
    let textReadSpawns = 0;
    let imageSigSpawns = 0;
    const broadcasts = [];

    let watcherStarts = 0;
    let watcherStops = 0;
    let watcherCallbacks = null;
    const fakeWatcher = {
      start(cbs) {
        watcherStarts++;
        watcherCallbacks = cbs;
        return true;
      },
      stop() {
        watcherStops++;
        watcherCallbacks = null;
      },
      isRunning: () => watcherCallbacks !== null,
    };

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        textReadSpawns++;
        return 'new-host-text 😊';
      },
      getOsClipboardImageSignature: async () => {
        imageSigSpawns++;
        return '';
      },
      readOsClipboardImage: async () => null,
      clipboardImageStore: {
        saveImage: async () => null,
        pruneToItems: async () => {},
      },
      clipboardWatcher: fakeWatcher,
      stateStore: {
        getState: () => ({
          roomSettings: { allowClipboard },
          clipboardHistory: [],
        }),
        recordClipboardItem: async () => {},
      },
      connectedClients: clients,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.getNow,
      seedOnStart: false,
    });

    await poller.start();
    // No clients connected yet -> watcher must not start
    assert.equal(watcherStarts, 0);
    assert.equal(poller.isWatching(), false);
    assert.equal(timers.getPendingCount(), 0);

    // Connect a client -> watcher starts lazily
    clients.add('client-1');
    poller.refresh();
    assert.equal(watcherStarts, 1);
    assert.equal(poller.isWatching(), true);
    assert.equal(timers.getPendingCount(), 0);

    // Advance 60 seconds with unchanged clipboard -> 0 OS read spawns
    await timers.advanceBy(60000);
    assert.equal(textReadSpawns, 0);
    assert.equal(imageSigSpawns, 0);
    assert.equal(broadcasts.length, 0);

    // Emit a new sequence number -> triggers one text read & broadcast
    watcherCallbacks.onChange('42');
    await timers.flushMicrotasks();
    assert.equal(textReadSpawns, 1);
    assert.equal(imageSigSpawns, 0);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.text, 'new-host-text 😊');

    // Duplicate sequence number is ignored
    watcherCallbacks.onChange('42');
    await timers.flushMicrotasks();
    assert.equal(textReadSpawns, 1);

    // Disabling allowClipboard stops watcher immediately with 0 pending timers
    allowClipboard = false;
    poller.refresh();
    assert.equal(watcherStops, 1);
    assert.equal(poller.isWatching(), false);
    assert.equal(timers.getPendingCount(), 0);

    // Re-enabling allowClipboard restarts watcher
    allowClipboard = true;
    poller.refresh();
    assert.equal(watcherStarts, 2);
    assert.equal(poller.isWatching(), true);

    // Disconnecting last client stops watcher immediately with 0 pending timers
    clients.clear();
    poller.refresh();
    assert.equal(watcherStops, 2);
    assert.equal(poller.isWatching(), false);
    assert.equal(timers.getPendingCount(), 0);

    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
  });

  it('serializes rapid watcher change events without overlapping reads and preserves echo suppression', async () => {
    const timers = createFakeTimers();
    let inFlight = 0;
    let maxConcurrent = 0;
    let lastSyncedOsClip = '';
    const deferreds = [createDeferred(), createDeferred()];
    let callIdx = 0;
    const broadcasts = [];
    let watcherCallbacks = null;

    const poller = createOsClipboardPoller({
      readOsClipboard: () => {
        inFlight++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        const d = deferreds[callIdx++];
        return d.promise.finally(() => {
          inFlight--;
        });
      },
      clipboardWatcher: {
        start(cbs) {
          watcherCallbacks = cbs;
          return true;
        },
        stop() {
          watcherCallbacks = null;
        },
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => {
        lastSyncedOsClip = t;
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.getNow,
      seedOnStart: false,
    });

    await poller.start();
    // Emit two sequence changes back-to-back while first read is still in flight
    watcherCallbacks.onChange('10');
    watcherCallbacks.onChange('11');
    await timers.flushMicrotasks();
    assert.equal(callIdx, 1);
    assert.equal(maxConcurrent, 1);

    // Resolve first read -> second read runs serialized
    deferreds[0].resolve('first-clip');
    await timers.flushMicrotasks();
    assert.equal(callIdx, 2);
    assert.equal(maxConcurrent, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.text, 'first-clip');

    // Simulate echo suppression on second change
    lastSyncedOsClip = 'remote-echo';
    deferreds[1].resolve('remote-echo');
    await timers.flushMicrotasks();
    assert.equal(broadcasts.length, 1);

    poller.stop();
  });

  it('preserves Windows OS probe signature instead of overwriting with SHA hash and forwards signature to readOsClipboardImage', async () => {
    const timers = createFakeTimers();
    const receivedReadArgs = [];
    let imageReads = 0;
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => '',
      getOsClipboardImageSignature: async () =>
        'WIN:1920x1080:b96b3caa-0728-11d3-9d7b-0000f81ef32e',
      readOsClipboardImage: async (opts) => {
        imageReads++;
        receivedReadArgs.push(opts);
        return {
          buffer: Buffer.from('fake-png-bytes'),
          mimeType: 'image/png',
          ext: 'png',
          size: 14,
          sha256: 'deadbeef',
          signature: 'SHA:deadbeef',
        };
      },
      clipboardImageStore: {
        saveImage: async (buf) => ({
          id: 'clipimg_1',
          imageId: 'clipimg_1',
          imageUrl: '/api/clipboard/image/clipimg_1',
          mimeType: 'image/png',
          size: buf.length,
          filename: 'clip.png',
          sha256: 'deadbeef',
          timestamp: 1000,
        }),
        pruneToItems: async () => {},
      },
      stateStore: {
        getState: () => ({
          roomSettings: { allowClipboard: true },
          clipboardHistory: [],
        }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    // First poll reads image and preserves WIN:... probe signature
    await poller.pollOnce();
    assert.equal(imageReads, 1);
    assert.equal(broadcasts.length, 1);
    assert.deepEqual(receivedReadArgs[0], {
      signature: 'WIN:1920x1080:b96b3caa-0728-11d3-9d7b-0000f81ef32e',
    });

    // Second poll sees identical WIN:... probe signature and does NOT call readOsClipboardImage again
    await poller.pollOnce();
    assert.equal(imageReads, 1);
    assert.equal(broadcasts.length, 1);

    poller.stop();
  });

  it('restarts crashed watcher with bounded exponential backoff and falls back to serialized polling after max retries', async () => {
    const timers = createFakeTimers();
    let watcherStarts = 0;
    let watcherCallbacks = null;
    let fallbackPollReads = 0;

    const fakeWatcher = {
      start(cbs) {
        watcherStarts++;
        watcherCallbacks = cbs;
        return true;
      },
      stop() {
        watcherCallbacks = null;
      },
    };

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        fallbackPollReads++;
        return `fallback-clip-${fallbackPollReads}`;
      },
      clipboardWatcher: fakeWatcher,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      watcherMaxRestarts: 3,
      watcherRestartBaseDelayMs: 1000,
      watcherRestartMaxDelayMs: 3000,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.getNow,
      seedOnStart: false,
    });

    await poller.start();
    assert.equal(watcherStarts, 1);
    assert.equal(poller.isUsingFallbackPolling(), false);

    // Crash 1 -> schedules restart after 1000ms
    watcherCallbacks.onExit({ code: 1, signal: null, error: null });
    assert.equal(poller.isWatching(), false);
    assert.equal(timers.getPendingCount(), 1);
    await timers.advanceBy(999);
    assert.equal(watcherStarts, 1);
    await timers.advanceBy(1);
    assert.equal(watcherStarts, 2);

    // Crash 2 -> schedules restart after 2000ms
    watcherCallbacks.onExit({ code: 1, signal: null, error: null });
    await timers.advanceBy(1999);
    assert.equal(watcherStarts, 2);
    await timers.advanceBy(1);
    assert.equal(watcherStarts, 3);

    // Crash 3 -> schedules restart after min(3000, 4000) = 3000ms (bounded!)
    watcherCallbacks.onExit({ code: 1, signal: null, error: null });
    await timers.advanceBy(2999);
    assert.equal(watcherStarts, 3);
    await timers.advanceBy(1);
    assert.equal(watcherStarts, 4);

    // Crash 4 -> max retries exceeded, falls back to serialized polling
    watcherCallbacks.onExit({ code: 1, signal: null, error: null });
    assert.equal(poller.isUsingFallbackPolling(), true);
    assert.equal(poller.isWatching(), false);
    assert.equal(fallbackPollReads, 0);

    await timers.advanceBy(900);
    assert.equal(fallbackPollReads, 1);
    assert.equal(watcherStarts, 4);

    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
  });

  it('stops watcher when host clipboard sync is paused and re-seeds baseline on resume without broadcasting items copied while paused', async () => {
    const timers = createFakeTimers();
    const policy = { paused: false, excludePasswords: true };
    let currentText = 'initial text';
    let currentImageSig = '';
    const broadcasts = [];
    const recorded = [];
    const watcherStarts = [];
    let watcherStops = 0;
    let watcherCallbacks = null;

    const fakeWatcher = {
      start(opts) {
        watcherStarts.push(opts);
        watcherCallbacks = opts;
        return true;
      },
      stop() {
        watcherStops++;
      },
    };

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => currentText,
      getOsClipboardImageSignature: async () => currentImageSig,
      readOsClipboardImage: async () => null,
      clipboardWatcher: fakeWatcher,
      getHostClipboardSyncPolicy: () => ({ ...policy }),
      stateStore: {
        getState: () => ({
          roomSettings: { allowClipboard: true },
          clipboardHistory: recorded,
        }),
        recordClipboardItem: async (item) => {
          recorded.push(item);
        },
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getHostName: () => 'TestHost',
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.getNow,
      seedOnStart: true,
    });

    await poller.start();
    assert.equal(poller.isWatching(), true);
    assert.equal(watcherStarts.length, 1);
    assert.equal(watcherStarts[0].excludePasswords, true);

    // Pause host sync -> stops watcher immediately
    policy.paused = true;
    await poller.refresh();
    assert.equal(poller.isWatching(), false);
    assert.equal(watcherStops, 1);

    // Copy private text while paused; even if a stray watcher event fires, nothing broadcasts
    currentText = 'private text copied while paused';
    watcherCallbacks.onChange('99');
    await timers.flushMicrotasks();
    assert.equal(broadcasts.length, 0);
    assert.equal(recorded.length, 0);

    // Resume host sync with reseed -> captures private text as baseline and restarts watcher
    policy.paused = false;
    await poller.refresh({ reseed: true });
    assert.equal(poller.isWatching(), true);
    assert.equal(watcherStarts.length, 2);

    // Re-checking current clipboard must NOT broadcast text copied while paused
    watcherCallbacks.onChange('100');
    await timers.flushMicrotasks();
    assert.equal(broadcasts.length, 0);
    assert.equal(recorded.length, 0);

    // Subsequent new copy after resume DOES broadcast
    currentText = 'new text after resume';
    watcherCallbacks.onChange('101');
    await timers.flushMicrotasks();
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.text, 'new text after resume');

    // Toggling excludePasswords restarts watcher with updated flag
    policy.excludePasswords = false;
    await poller.refresh();
    assert.equal(watcherStarts.length, 3);
    assert.equal(watcherStarts[2].excludePasswords, false);

    poller.stop();
  });

  it('spawns zero reads and schedules zero timers when enabled is false (headless Linux)', async () => {
    const timers = createFakeTimers();
    let readCalls = 0;
    let sigCalls = 0;
    let watcherStarts = 0;

    const poller = createOsClipboardPoller({
      enabled: false,
      readOsClipboard: async () => {
        readCalls++;
        return 'should-never-read';
      },
      getOsClipboardImageSignature: async () => {
        sigCalls++;
        return 'LINUX:image/png:' + 'a'.repeat(64);
      },
      readOsClipboardImage: async () => null,
      clipboardWatcher: {
        start() {
          watcherStarts++;
          return true;
        },
        stop() {},
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await poller.start();
    poller.refresh();
    await poller.pollOnce();
    await timers.advanceBy(10000);
    poller.stop();

    assert.equal(readCalls, 0);
    assert.equal(sigCalls, 0);
    assert.equal(watcherStarts, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('gates X11 lazyPolling so timers run only when clients are connected and allowClipboard is enabled', async () => {
    const timers = createFakeTimers();
    const clients = new Set();
    let allowClipboard = true;
    let readCalls = 0;
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      lazyPolling: true,
      readOsClipboard: async () => {
        readCalls++;
        return `x11-clip-${readCalls}`;
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: clients,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    assert.equal(timers.getPendingCount(), 0);
    await timers.advanceBy(5000);
    assert.equal(readCalls, 0);

    // Connecting a client starts lazy polling
    clients.add('phone-1');
    poller.refresh();
    assert.equal(timers.getPendingCount(), 1);
    await timers.advanceBy(900);
    assert.equal(readCalls, 1);
    assert.equal(broadcasts.length, 1);

    // Disabling allowClipboard clears poll timer immediately
    allowClipboard = false;
    poller.refresh();
    assert.equal(timers.getPendingCount(), 0);
    await timers.advanceBy(5000);
    assert.equal(readCalls, 1);

    // Re-enabling allowClipboard resumes polling, then disconnecting last client stops it
    allowClipboard = true;
    poller.refresh();
    assert.equal(timers.getPendingCount(), 1);
    clients.clear();
    poller.refresh();
    assert.equal(timers.getPendingCount(), 0);
    await timers.advanceBy(5000);
    assert.equal(readCalls, 1);

    poller.stop();
  });

  it('broadcasts two consecutive distinct Linux PNG images using SHA-256 signatures and suppresses echoes', async () => {
    const timers = createFakeTimers();
    const broadcasts = [];
    let lastImageHash = '';

    const png1 = {
      buffer: Buffer.from('png-one'),
      mimeType: 'image/png',
      ext: 'png',
      size: 7,
      sha256: '1'.repeat(64),
      signature: `LINUX:image/png:${'1'.repeat(64)}`,
    };
    const png2 = {
      buffer: Buffer.from('png-two'),
      mimeType: 'image/png',
      ext: 'png',
      size: 7,
      sha256: '2'.repeat(64),
      signature: `LINUX:image/png:${'2'.repeat(64)}`,
    };
    const png3Echo = {
      buffer: Buffer.from('png-echo'),
      mimeType: 'image/png',
      ext: 'png',
      size: 8,
      sha256: '3'.repeat(64),
      signature: `LINUX:image/png:${'3'.repeat(64)}`,
    };
    let currentImage = png1;
    let saveSeq = 0;

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => '',
      getOsClipboardImageSignature: async () => currentImage.signature,
      readOsClipboardImage: async () => currentImage,
      clipboardImageStore: {
        saveImage: async (buf) => {
          saveSeq++;
          return {
            id: `clipimg_${saveSeq}`,
            imageId: `clipimg_${saveSeq}`,
            imageUrl: `/api/clipboard/image/clipimg_${saveSeq}`,
            mimeType: 'image/png',
            size: buf.length,
            filename: `shot_${saveSeq}.png`,
            sha256: currentImage.sha256,
            timestamp: 1000 + saveSeq,
          };
        },
        pruneToItems: async () => {},
      },
      stateStore: {
        getState: () => ({
          roomSettings: { allowClipboard: true },
          clipboardHistory: [],
        }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['phone-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClipImageHash: () => lastImageHash,
      setLastSyncedOsClipImageHash: (h) => {
        lastImageHash = h;
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    // First PNG triggers broadcast
    await poller.pollOnce();
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.sha256, png1.sha256);

    // Second distinct PNG also triggers broadcast (not dropped by static MIME signature)
    currentImage = png2;
    await poller.pollOnce();
    assert.equal(broadcasts.length, 2);
    assert.equal(broadcasts[1].payload.sha256, png2.sha256);

    // Incoming peer image sets lastImageHash -> echo is suppressed
    lastImageHash = png3Echo.sha256;
    currentImage = png3Echo;
    await poller.pollOnce();
    assert.equal(broadcasts.length, 2);

    poller.stop();
  });
});
