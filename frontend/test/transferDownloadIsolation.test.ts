import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { performance } from 'node:perf_hooks';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildActiveDownloadIndex,
  createTransferManagerStore,
  TransferManagerContext,
  TransferManagerStoreContext,
  useActiveDownloadForKey,
  useTransferActions,
  type TransferManagerContextValue,
} from '../src/hooks/useTransferManager.ts';
import type {
  TransferJob,
  TransferManager,
  TransferManagerSnapshot,
} from '../src/utils/transferManager.ts';

function makeJob(overrides: Partial<TransferJob> & { id: string }): TransferJob {
  const now = Date.now();
  return {
    kind: 'download',
    label: overrides.trackingKey ?? overrides.id,
    status: 'active',
    percent: 25,
    canRetry: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSnapshot(jobs: TransferJob[]): TransferManagerSnapshot {
  return {
    jobs,
    activeCount: jobs.filter((j) => j.status === 'active').length,
    queuedCount: jobs.filter((j) => j.status === 'queued').length,
    pausedCount: jobs.filter((j) => j.status === 'paused').length,
    failedCount: jobs.filter((j) => j.status === 'failed' || j.status === 'partial').length,
    completedCount: jobs.filter(
      (j) => j.status === 'completed' || j.status === 'started_native'
    ).length,
  };
}

function createMockManager(initialJobs: TransferJob[]) {
  let snapshot = makeSnapshot(initialJobs);
  const listeners = new Set<() => void>();
  let snapshotReads = 0;

  const manager: TransferManager = {
    enqueueUpload: () => 'u1',
    enqueueDownload: () => 'd1',
    enqueueBatchZipDownload: () => 'z1',
    recordCompletedDownload: () => 'c1',
    pauseTransfer: () => {},
    resumeTransfer: () => {},
    cancelTransfer: () => {},
    retryTransfer: () => {},
    retryTransferFile: () => {},
    skipTransferFile: () => {},
    redownloadTransfer: () => {},
    dismissTransfer: () => {},
    clearCompleted: () => {},
    setCallbacks: () => {},
    getSnapshot: () => {
      snapshotReads += 1;
      return snapshot;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy: () => {
      listeners.clear();
    },
  };

  return {
    manager,
    getSnapshotReads: () => snapshotReads,
    emitJobs: (jobs: TransferJob[]) => {
      snapshot = makeSnapshot(jobs);
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

describe('buildActiveDownloadIndex', () => {
  it('indexes active and queued downloads by trackingKey with first-match semantics', () => {
    const firstActive = makeJob({
      id: 'dl-1',
      trackingKey: 'report.pdf',
      status: 'active',
      percent: 40,
    });
    const duplicateQueued = makeJob({
      id: 'dl-2',
      trackingKey: 'report.pdf',
      status: 'queued',
      percent: 0,
    });
    const queuedOther = makeJob({
      id: 'dl-3',
      trackingKey: 'Folder/nested.txt',
      status: 'queued',
      percent: 0,
    });
    const emptyKeyDownload = makeJob({
      id: 'dl-4',
      trackingKey: '',
      status: 'active',
      percent: 10,
    });
    const uploadSameKey = makeJob({
      id: 'up-1',
      kind: 'upload',
      trackingKey: 'upload.bin',
      status: 'active',
      percent: 55,
    });
    const completedDownload = makeJob({
      id: 'dl-5',
      trackingKey: 'done.zip',
      status: 'completed',
      percent: 100,
    });
    const pausedDownload = makeJob({
      id: 'dl-6',
      trackingKey: 'paused.iso',
      status: 'paused',
      percent: 33,
    });
    const untrackableDownload = makeJob({
      id: 'dl-7',
      trackingKey: undefined,
      status: 'active',
      percent: 12,
    });

    const index = buildActiveDownloadIndex([
      uploadSameKey,
      completedDownload,
      pausedDownload,
      untrackableDownload,
      firstActive,
      duplicateQueued,
      queuedOther,
      emptyKeyDownload,
    ]);

    assert.equal(index.size, 3);
    assert.strictEqual(index.get('report.pdf'), firstActive);
    assert.strictEqual(index.get('Folder/nested.txt'), queuedOther);
    assert.strictEqual(index.get(''), emptyKeyDownload);
    assert.equal(index.get('upload.bin'), undefined);
    assert.equal(index.get('done.zip'), undefined);
    assert.equal(index.get('paused.iso'), undefined);
  });
});

describe('createTransferManagerStore', () => {
  it('caches the active-download index per snapshot and refreshes when snapshot updates', () => {
    const initialJob = makeJob({
      id: 'dl-1',
      trackingKey: 'video.mp4',
      status: 'active',
      percent: 15,
    });
    const { manager, emitJobs } = createMockManager([initialJob]);
    const store = createTransferManagerStore(manager);

    assert.strictEqual(store.getActiveDownloadForKey('video.mp4'), initialJob);
    assert.equal(store.getActiveDownloadForKey('other.mp4'), undefined);

    const updatedJob = { ...initialJob, percent: 80 };
    emitJobs([updatedJob]);

    assert.strictEqual(store.getActiveDownloadForKey('video.mp4'), updatedJob);
    assert.equal(store.getActiveDownloadForKey('video.mp4')?.percent, 80);

    emitJobs([{ ...updatedJob, status: 'completed', percent: 100 }]);
    assert.equal(store.getActiveDownloadForKey('video.mp4'), undefined);
  });

  it('scales in O(1) per row across 2,000 rows and 50 jobs per transfer tick', () => {
    const rowCount = 2000;
    const jobCount = 50;
    const rowKeys = Array.from({ length: rowCount }, (_, i) => `file_${i}.bin`);
    const baseJobs: TransferJob[] = Array.from({ length: jobCount }, (_, i) =>
      makeJob({
        id: `job_${i}`,
        kind: i % 5 === 0 ? 'upload' : 'download',
        trackingKey: `file_${i * 10}.bin`,
        status: i % 7 === 0 ? 'completed' : i % 3 === 0 ? 'queued' : 'active',
        percent: i,
      })
    );

    const { manager, emitJobs } = createMockManager(baseJobs);
    const store = createTransferManagerStore(manager);

    // Warmup
    for (let i = 0; i < rowCount; i += 1) {
      store.getActiveDownloadForKey(rowKeys[i]);
    }

    const ticks = 40;
    const start = performance.now();
    let matchedCount = 0;
    for (let tick = 0; tick < ticks; tick += 1) {
      const nextJobs = baseJobs.slice();
      nextJobs[1] = { ...baseJobs[1], percent: (tick * 2) % 100 };
      emitJobs(nextJobs);

      for (let r = 0; r < rowCount; r += 1) {
        if (store.getActiveDownloadForKey(rowKeys[r])) {
          matchedCount += 1;
        }
      }
    }
    const meanMs = (performance.now() - start) / ticks;

    assert.ok(matchedCount > 0, 'Expected active download matches during benchmark');
    assert.ok(
      meanMs < 2.0,
      `Expected O(1) indexed lookup for 2,000 rows x 50 jobs to stay well below 2.0 ms/tick, got ${meanMs.toFixed(4)} ms`
    );
  });
});

describe('useActiveDownloadForKey and useTransferActions fallbacks', () => {
  it('reads from TransferManagerStoreContext when provided', () => {
    const activeJob = makeJob({
      id: 'dl-store',
      trackingKey: 'archive.zip',
      status: 'active',
      percent: 62,
    });
    const { manager } = createMockManager([activeJob]);
    const store = createTransferManagerStore(manager);

    const Probe: React.FC = () => {
      const actions = useTransferActions();
      const job = useActiveDownloadForKey('archive.zip');
      const idle = useActiveDownloadForKey('idle.txt');
      return React.createElement(
        'div',
        null,
        `${typeof actions.enqueueDownload}:${job?.percent ?? 'none'}:${idle ? 'busy' : 'idle'}`
      );
    };

    const html = renderToStaticMarkup(
      React.createElement(
        TransferManagerStoreContext,
        { value: store },
        React.createElement(Probe)
      )
    );
    assert.equal(html, '<div>function:62:idle</div>');
  });

  it('falls back cleanly to mocked TransferManagerContext without TransferManagerStoreContext', () => {
    const legacyJob = makeJob({
      id: 'dl-legacy',
      trackingKey: 'legacy.pdf',
      status: 'queued',
      percent: 0,
    });
    const legacyCtx: TransferManagerContextValue = {
      ...makeSnapshot([legacyJob]),
      enqueueUpload: () => 'u',
      enqueueDownload: () => 'd',
      enqueueBatchZipDownload: () => 'z',
      recordCompletedDownload: () => 'c',
      pauseTransfer: () => {},
      resumeTransfer: () => {},
      cancelTransfer: () => {},
      retryTransfer: () => {},
      retryTransferFile: () => {},
      skipTransferFile: () => {},
      redownloadTransfer: () => {},
      dismissTransfer: () => {},
      clearCompleted: () => {},
      setCallbacks: () => {},
      getActiveDownloadForKey: (key) => (key === 'legacy.pdf' ? legacyJob : undefined),
    };

    const Probe: React.FC = () => {
      const actions = useTransferActions();
      const job = useActiveDownloadForKey('legacy.pdf');
      return React.createElement(
        'div',
        null,
        `${typeof actions.enqueueDownload}:${job?.status ?? 'none'}`
      );
    };

    const html = renderToStaticMarkup(
      React.createElement(
        TransferManagerContext,
        { value: legacyCtx },
        React.createElement(Probe)
      )
    );
    assert.equal(html, '<div>function:queued</div>');
  });

  it('falls back cleanly to explicit getActiveDownload prop when rendered standalone without any provider', () => {
    const standaloneJob = makeJob({
      id: 'dl-standalone',
      trackingKey: 'Docs/readme.md',
      status: 'active',
      percent: 77,
    });

    const Probe: React.FC = () => {
      const job = useActiveDownloadForKey('Docs/readme.md', (key) =>
        key === 'Docs/readme.md' ? standaloneJob : undefined
      );
      return React.createElement('div', null, `${job?.percent ?? 'none'}`);
    };

    const html = renderToStaticMarkup(React.createElement(Probe));
    assert.equal(html, '<div>77</div>');
  });
});
