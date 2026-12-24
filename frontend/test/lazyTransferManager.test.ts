import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createLazyTransferManager,
  type TransferManagerModule,
} from '../src/utils/lazyTransferManager.ts';
import type {
  TransferJob,
  TransferManager,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
} from '../src/utils/transferManager.ts';

interface FakeManagerRecord {
  ops: Array<{ op: string; args: unknown[] }>;
  destroyed: boolean;
  callbacksHistory: Array<TransferManagerCallbacks | undefined>;
  emitSnapshot: (next: TransferManagerSnapshot) => void;
  manager: TransferManager;
}

function createFakeTransferManager(initialCallbacks?: TransferManagerCallbacks): FakeManagerRecord {
  const ops: Array<{ op: string; args: unknown[] }> = [];
  const callbacksHistory: Array<TransferManagerCallbacks | undefined> = [initialCallbacks];
  const listeners = new Set<() => void>();
  let seq = 0;
  let snapshot: TransferManagerSnapshot = {
    jobs: [],
    activeCount: 0,
    queuedCount: 0,
    pausedCount: 0,
    failedCount: 0,
    completedCount: 0,
  };

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const addJob = (kind: 'upload' | 'download', label: string, status: TransferJob['status']) => {
    seq += 1;
    const id = `real_${kind}_${seq}`;
    const now = Date.now();
    const job: TransferJob = {
      id,
      kind,
      label,
      status,
      percent: status === 'completed' ? 100 : 0,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    };
    snapshot = {
      ...snapshot,
      jobs: [job, ...snapshot.jobs],
      queuedCount: snapshot.queuedCount + (status === 'queued' ? 1 : 0),
      completedCount: snapshot.completedCount + (status === 'completed' ? 1 : 0),
    };
    emit();
    return id;
  };

  const record: FakeManagerRecord = {
    ops,
    destroyed: false,
    callbacksHistory,
    emitSnapshot: (next) => {
      snapshot = next;
      emit();
    },
    manager: {
      enqueueUpload: (input) => {
        ops.push({ op: 'enqueueUpload', args: [input] });
        return addJob('upload', input.label || 'upload', 'queued');
      },
      enqueueDownload: (input) => {
        ops.push({ op: 'enqueueDownload', args: [input] });
        return addJob('download', input.label || input.filename, 'queued');
      },
      enqueueBatchZipDownload: (input) => {
        ops.push({ op: 'enqueueBatchZipDownload', args: [input] });
        return addJob('download', input.label || input.filename, 'queued');
      },
      recordCompletedDownload: (input) => {
        ops.push({ op: 'recordCompletedDownload', args: [input] });
        return addJob('download', input.label || input.filename, 'completed');
      },
      pauseTransfer: (id) => {
        ops.push({ op: 'pauseTransfer', args: [id] });
      },
      resumeTransfer: (id) => {
        ops.push({ op: 'resumeTransfer', args: [id] });
      },
      cancelTransfer: (id) => {
        ops.push({ op: 'cancelTransfer', args: [id] });
      },
      retryTransfer: (id) => {
        ops.push({ op: 'retryTransfer', args: [id] });
      },
      retryTransferFile: (jobId, fileKey) => {
        ops.push({ op: 'retryTransferFile', args: [jobId, fileKey] });
      },
      skipTransferFile: (jobId, fileKey) => {
        ops.push({ op: 'skipTransferFile', args: [jobId, fileKey] });
      },
      redownloadTransfer: (id) => {
        ops.push({ op: 'redownloadTransfer', args: [id] });
      },
      dismissTransfer: (id) => {
        ops.push({ op: 'dismissTransfer', args: [id] });
      },
      clearCompleted: () => {
        ops.push({ op: 'clearCompleted', args: [] });
      },
      setCallbacks: (callbacks) => {
        ops.push({ op: 'setCallbacks', args: [callbacks] });
        callbacksHistory.push(callbacks);
      },
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      destroy: () => {
        record.destroyed = true;
        listeners.clear();
      },
    },
  };

  return record;
}

describe('createLazyTransferManager', () => {
  it('stays idle with an empty snapshot and does not load on setCallbacks or control no-ops', () => {
    let loadCalls = 0;
    const lazy = createLazyTransferManager({
      loadModule: async () => {
        loadCalls += 1;
        return { createTransferManager: (deps) => createFakeTransferManager(deps?.callbacks).manager };
      },
    });

    const snap = lazy.getSnapshot();
    assert.deepEqual(snap.jobs, []);
    assert.equal(snap.activeCount, 0);
    assert.equal(snap.queuedCount, 0);
    assert.equal(snap.pausedCount, 0);
    assert.equal(snap.failedCount, 0);
    assert.equal(snap.completedCount, 0);
    assert.equal(lazy.isLoaded(), false);

    lazy.setCallbacks({ onToast: () => {} });
    lazy.pauseTransfer('missing');
    lazy.cancelTransfer('missing');
    lazy.clearCompleted();

    assert.equal(loadCalls, 0, 'Idle operations must not trigger transferManager chunk load');
    assert.equal(lazy.isLoaded(), false);
  });

  it('buffers enqueue calls, setCallbacks updates, and control ops while loading and replays in strict arrival order', async () => {
    let resolveLoad!: (mod: TransferManagerModule) => void;
    let loadCalls = 0;
    let fakeRecord!: FakeManagerRecord;

    const initialCallbacks: TransferManagerCallbacks = { onToast: () => {} };
    const updatedCallbacks: TransferManagerCallbacks = { onToast: () => {} };

    const lazy = createLazyTransferManager({
      callbacks: initialCallbacks,
      loadModule: () => {
        loadCalls += 1;
        return new Promise<TransferManagerModule>((resolve) => {
          resolveLoad = resolve;
        });
      },
    });

    let notifications = 0;
    const unsubscribe = lazy.subscribe(() => {
      notifications += 1;
    });

    const uploadId = lazy.enqueueUpload({
      items: [],
      sender: 'Host',
      label: 'report.pdf',
    });
    assert.equal(typeof uploadId, 'string');
    assert.ok(uploadId.length > 0);
    assert.equal(loadCalls, 1);

    // Additional calls arriving while chunk is still in flight
    lazy.setCallbacks(updatedCallbacks);
    const downloadId = lazy.enqueueDownload({
      path: '/api/files/a.zip',
      filename: 'a.zip',
      fileSize: 1024,
    });
    const zipId = lazy.enqueueBatchZipDownload({
      relativePaths: ['a.txt', 'b.txt'],
      filename: 'bundle.zip',
    });
    const completedId = lazy.recordCompletedDownload({
      filename: 'secret.txt',
      totalBytes: 42,
    });
    lazy.pauseTransfer(uploadId);
    lazy.cancelTransfer(downloadId);

    assert.equal(loadCalls, 1, 'Concurrent calls while loading must share one dynamic import');
    assert.equal(typeof zipId, 'string');
    assert.equal(typeof completedId, 'string');
    assert.equal(lazy.getSnapshot().jobs.length, 0);

    resolveLoad({
      createTransferManager: (deps) => {
        fakeRecord = createFakeTransferManager(deps?.callbacks);
        return fakeRecord.manager;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(lazy.isLoaded(), true);
    assert.equal(fakeRecord.callbacksHistory[0], initialCallbacks);
    assert.equal(fakeRecord.callbacksHistory[1], updatedCallbacks);

    assert.deepEqual(
      fakeRecord.ops.map((entry) => entry.op),
      [
        'enqueueUpload',
        'setCallbacks',
        'enqueueDownload',
        'enqueueBatchZipDownload',
        'recordCompletedDownload',
        'pauseTransfer',
        'cancelTransfer',
      ]
    );

    // Verify pending IDs were translated to the real job IDs assigned during replay
    assert.equal(fakeRecord.ops[5].args[0], 'real_upload_1');
    assert.equal(fakeRecord.ops[6].args[0], 'real_download_2');
    assert.equal(lazy.getSnapshot().jobs.length, 4);
    assert.ok(notifications > 0, 'Subscribers must be notified once replayed jobs populate snapshot');

    unsubscribe();
    lazy.destroy();
    assert.equal(fakeRecord.destroyed, true);
  });

  it('resets in-flight loader and reports toast error on chunk-load failure so users can retry', async () => {
    let attempts = 0;
    const toasts: Array<{ msg: string; type?: string }> = [];
    let fakeRecord: FakeManagerRecord | null = null;

    const lazy = createLazyTransferManager({
      callbacks: {
        onToast: (msg, type) => {
          toasts.push({ msg, type });
        },
      },
      loadModule: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('ChunkLoadError: network offline');
        }
        return {
          createTransferManager: (deps) => {
            fakeRecord = createFakeTransferManager(deps?.callbacks);
            return fakeRecord.manager;
          },
        };
      },
    });

    lazy.enqueueDownload({ path: '/api/files/first.bin', filename: 'first.bin' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(attempts, 1);
    assert.equal(lazy.isLoaded(), false);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'error');
    assert.match(toasts[0].msg, /transfer engine/i);

    // Retry after network recovers
    lazy.enqueueDownload({ path: '/api/files/retry.bin', filename: 'retry.bin' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(attempts, 2);
    assert.equal(lazy.isLoaded(), true);
    assert.ok(fakeRecord !== null);
    // Only the retried call should replay (failed call was cleared)
    assert.equal((fakeRecord as FakeManagerRecord).ops.length, 1);
    assert.equal(
      ((fakeRecord as FakeManagerRecord).ops[0].args[0] as { filename: string }).filename,
      'retry.bin'
    );
  });

  it('does not instantiate or leak listeners when destroyed before dynamic import resolves', async () => {
    let resolveLoad!: (mod: TransferManagerModule) => void;
    let createCalls = 0;

    const lazy = createLazyTransferManager({
      loadModule: () =>
        new Promise<TransferManagerModule>((resolve) => {
          resolveLoad = resolve;
        }),
    });

    const detach = lazy.attach();
    lazy.enqueueUpload({ items: [], sender: 'Host', label: 'orphan.txt' });

    // Unmount before dynamic import resolves
    detach();

    resolveLoad({
      createTransferManager: (deps) => {
        createCalls += 1;
        return createFakeTransferManager(deps?.callbacks).manager;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(createCalls, 0, 'Destroyed lazy manager must not construct underlying manager');
    assert.equal(lazy.isLoaded(), false);
    assert.deepEqual(lazy.getSnapshot().jobs, []);
  });
});
