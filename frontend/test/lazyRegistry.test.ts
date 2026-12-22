import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type React from 'react';
import {
  createLazyComponent,
  createPrefetchHandlers,
  isSaveDataEnabled,
} from '../src/utils/lazyCore.ts';
import {
  getSuspenseLoadingSnapshot,
  registerPendingLoadingShell,
  subscribeSuspenseLoading,
} from '../src/utils/suspenseProgress.ts';
import {
  DEFAULT_SKELETON_DELAY_MS,
  scheduleDelayedReveal,
} from '../src/utils/delayedReveal.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const DummyComponent: React.FC = () => null;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('lazyRegistry intent-based chunk prefetching', () => {
  it('caches in-flight and resolved promises so preload() is idempotent', async () => {
    let calls = 0;
    let resolveLoader!: (value: { default: typeof DummyComponent }) => void;
    const loaderPromise = new Promise<{ default: typeof DummyComponent }>((resolve) => {
      resolveLoader = resolve;
    });

    const entry = createLazyComponent(
      () => {
        calls += 1;
        return loaderPromise;
      },
      { shouldSkipPrefetch: () => false }
    );

    assert.equal(entry.isLoaded(), false);

    const p1 = entry.preload();
    const p2 = entry.preload();
    const p3 = entry.preload();
    assert.equal(calls, 1, 'Concurrent preload() calls must share a single network request');

    resolveLoader({ default: DummyComponent });
    await Promise.all([p1, p2, p3]);
    assert.equal(entry.isLoaded(), true);

    await entry.preload();
    assert.equal(calls, 1, 'Subsequent preload() calls after load must not re-invoke loader');
  });

  it('skips speculative prefetching when saveData is enabled unless forced', async () => {
    assert.equal(isSaveDataEnabled({ connection: { saveData: true } }), true);
    assert.equal(isSaveDataEnabled({ connection: { saveData: false } }), false);
    assert.equal(isSaveDataEnabled({}), false);
    assert.equal(isSaveDataEnabled(null), false);

    let calls = 0;
    let saveData = true;
    const entry = createLazyComponent(
      async () => {
        calls += 1;
        return { default: DummyComponent };
      },
      { shouldSkipPrefetch: () => saveData }
    );

    await entry.preload();
    assert.equal(calls, 0, 'Speculative preload must be skipped when saveData is enabled');
    assert.equal(entry.isLoaded(), false);

    await entry.preload({ force: true });
    assert.equal(calls, 1, 'Forced preload should bypass saveData check');
    assert.equal(entry.isLoaded(), true);
  });

  it('fails silently on prefetch error and resets in-flight state so later attempts retry', async () => {
    let calls = 0;
    const entry = createLazyComponent(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('Simulated offline chunk failure');
        }
        return { default: DummyComponent };
      },
      { shouldSkipPrefetch: () => false }
    );

    await assert.doesNotReject(async () => {
      await entry.preload();
    });
    assert.equal(calls, 1);
    assert.equal(entry.isLoaded(), false);

    await entry.preload();
    assert.equal(calls, 2, 'Subsequent load should retry after a failed prefetch');
    assert.equal(entry.isLoaded(), true);
  });

  it('wires onMouseEnter, onFocus, and onTouchStart prefetch handlers', () => {
    let calls = 0;
    const handlers = createPrefetchHandlers(async () => {
      calls += 1;
    });

    handlers.onMouseEnter();
    handlers.onFocus();
    handlers.onTouchStart();
    assert.equal(calls, 3);
  });
});

describe('suspenseProgress active loading tracker', () => {
  it('tracks concurrent pending shells and notifies subscribers', () => {
    const snapshots: Array<{ isLoading: boolean; pendingCount: number; label: string | null }> = [];
    const unsubscribe = subscribeSuspenseLoading(() => {
      snapshots.push({ ...getSuspenseLoadingSnapshot() });
    });

    const releaseClipboard = registerPendingLoadingShell('Universal Clipboard');
    assert.equal(getSuspenseLoadingSnapshot().isLoading, true);
    assert.equal(getSuspenseLoadingSnapshot().pendingCount, 1);
    assert.equal(getSuspenseLoadingSnapshot().label, 'Universal Clipboard');

    const releaseModal = registerPendingLoadingShell('AirBridge Pairing');
    assert.equal(getSuspenseLoadingSnapshot().pendingCount, 2);
    assert.equal(getSuspenseLoadingSnapshot().label, 'AirBridge Pairing');

    releaseModal();
    assert.equal(getSuspenseLoadingSnapshot().pendingCount, 1);
    assert.equal(getSuspenseLoadingSnapshot().label, 'Universal Clipboard');

    // Releasing twice must be a safe no-op
    releaseModal();
    assert.equal(getSuspenseLoadingSnapshot().pendingCount, 1);

    releaseClipboard();
    assert.equal(getSuspenseLoadingSnapshot().isLoading, false);
    assert.equal(getSuspenseLoadingSnapshot().pendingCount, 0);
    assert.equal(getSuspenseLoadingSnapshot().label, null);

    unsubscribe();
    assert.equal(snapshots.length, 4);
  });
});

describe('unified loading shells and Suspense guardrails', () => {
  it('eliminates all <Suspense fallback={null}> boundaries in frontend/src', () => {
    const files = collectSourceFiles(SRC_DIR);
    const offenders: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (/fallback=\{\s*null\s*\}/.test(content)) {
        offenders.push(path.relative(SRC_DIR, file));
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Expected zero <Suspense fallback={null}> boundaries, found in: ${offenders.join(', ')}`
    );
  });

  it('announces active loading with role="status" and aria-live="polite" across all loading shells', () => {
    const shellsSrc = fs.readFileSync(
      path.join(SRC_DIR, 'components/LoadingShells.tsx'),
      'utf8'
    );
    const statusMatches = shellsSrc.match(/role="status"/g) || [];
    const liveMatches = shellsSrc.match(/aria-live="polite"/g) || [];

    assert.ok(statusMatches.length >= 4, 'All four loading shell variants must render role="status"');
    assert.ok(liveMatches.length >= 4, 'All four loading shell variants must render aria-live="polite"');
    assert.ok(shellsSrc.includes('role="dialog"'), 'ModalLoadingShell must render role="dialog"');
    assert.ok(shellsSrc.includes('aria-modal="true"'), 'ModalLoadingShell must set aria-modal="true"');
    assert.ok(shellsSrc.includes("t('common.loading')"), 'Loading shells must reuse localized common.loading');
    assert.ok(shellsSrc.includes("t('common.close')"), 'ModalLoadingShell must reuse localized common.close');
    assert.ok(shellsSrc.includes("t('common.cancel')"), 'TabLoadingShell must reuse localized common.cancel');
  });

  it('disables loading sweep, spinner, and skeleton pulse animations under prefers-reduced-motion: reduce', () => {
    const cssSrc = fs.readFileSync(path.join(SRC_DIR, 'index.css'), 'utf8');
    const reducedMotionIdx = cssSrc.indexOf('@media (prefers-reduced-motion: reduce)');
    assert.ok(reducedMotionIdx !== -1, 'Expected prefers-reduced-motion media query in index.css');
    const reducedBlock = cssSrc.slice(reducedMotionIdx, reducedMotionIdx + 700);
    assert.ok(reducedBlock.includes('.ab-indeterminate-bar'), 'Reduced motion must override .ab-indeterminate-bar');
    assert.ok(reducedBlock.includes('.ab-loading-spinner'), 'Reduced motion must override .ab-loading-spinner');
    assert.ok(reducedBlock.includes('.ab-skeleton-pulse'), 'Reduced motion must override .ab-skeleton-pulse');
  });

  it('uses DelayedReveal with 150ms default delay and drawer support in LoadingShells.tsx', () => {
    const shellsSrc = fs.readFileSync(
      path.join(SRC_DIR, 'components/LoadingShells.tsx'),
      'utf8'
    );
    assert.ok(shellsSrc.includes('export const DelayedReveal'), 'LoadingShells must export DelayedReveal');
    assert.ok(shellsSrc.includes('DEFAULT_SKELETON_DELAY_MS'), 'LoadingShells must default to 150ms delay');
    assert.ok(shellsSrc.includes('ab-skeleton-pulse'), 'LoadingShells must apply ab-skeleton-pulse to skeleton blocks');
    assert.ok(shellsSrc.includes('var(--surface-alt)'), 'LoadingShells must use --surface-alt token');
    assert.ok(shellsSrc.includes('var(--border)'), 'LoadingShells must use --border token');
    assert.ok(shellsSrc.includes("variant?: 'modal' | 'drawer'"), 'ModalLoadingShell must support drawer variant');
  });
});

describe('delayedReveal 150ms fallback timer', () => {
  it('defaults to 150ms delay and only reveals after the delay elapses', () => {
    assert.equal(DEFAULT_SKELETON_DELAY_MS, 150);

    const state: { cb: (() => void) | null; ms: number; revealed: boolean } = {
      cb: null,
      ms: -1,
      revealed: false,
    };

    const cleanup = scheduleDelayedReveal(
      DEFAULT_SKELETON_DELAY_MS,
      () => {
        state.revealed = true;
      },
      {
        setTimeout: (cb, ms) => {
          state.cb = cb;
          state.ms = ms;
          return 42 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      }
    );

    assert.equal(state.ms, 150, 'Timer must be scheduled for 150ms');
    assert.equal(state.revealed, false, 'Fallback must stay hidden before 150ms');

    state.cb?.();
    assert.equal(state.revealed, true, 'Fallback must reveal once 150ms elapses');
    cleanup();
  });

  it('clears pending timer on unmount so fast chunk loads never invoke stale reveal callbacks', () => {
    const state: {
      cb: (() => void) | null;
      clearedHandle: ReturnType<typeof setTimeout> | null;
      revealCount: number;
    } = {
      cb: null,
      clearedHandle: null,
      revealCount: 0,
    };
    const fakeHandle = 99 as unknown as ReturnType<typeof setTimeout>;

    const cleanup = scheduleDelayedReveal(
      150,
      () => {
        state.revealCount += 1;
      },
      {
        setTimeout: (cb) => {
          state.cb = cb;
          return fakeHandle;
        },
        clearTimeout: (handle) => {
          state.clearedHandle = handle;
        },
      }
    );

    // Simulate unmount before 150ms elapses
    cleanup();
    assert.equal(state.clearedHandle, fakeHandle, 'Cleanup must clear the scheduled timeout handle');

    // Calling cleanup twice is a safe no-op, and even a stray callback firing must not reveal
    cleanup();
    state.cb?.();
    assert.equal(state.revealCount, 0, 'Unmounted fallback must never trigger reveal callback');
  });

  it('reveals immediately without scheduling a timer when delayMs is 0', () => {
    let timerScheduled = false;
    let revealed = false;

    const cleanup = scheduleDelayedReveal(
      0,
      () => {
        revealed = true;
      },
      {
        setTimeout: () => {
          timerScheduled = true;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      }
    );

    assert.equal(timerScheduled, false);
    assert.equal(revealed, true);
    cleanup();
  });
});
