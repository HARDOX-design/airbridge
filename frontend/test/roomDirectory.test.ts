import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_DIRECTORY_UNDO_WINDOW_MS,
  createDeferredRemovalQueue,
  formatLastSeen,
  getResolvedDeviceName,
  markRoomDirectoryOffline,
  partitionRoomDirectory,
  resolveNextRoomAlias,
  restoreRemovedRoomDirectoryEntry,
  sanitizeAliasInput,
  type RoomDirectoryEntry,
} from '../src/utils/roomDirectory.ts';
import { loadLocaleCatalog } from '../src/i18n/locale.ts';

describe('roomDirectory frontend utilities', () => {
  it('resolves roomAlias ahead of lastKnownName and falls back safely', () => {
    assert.equal(getResolvedDeviceName({ roomAlias: 'Studio Mac', lastKnownName: 'MacBook' }), 'Studio Mac');
    assert.equal(getResolvedDeviceName({ roomAlias: '   ', lastKnownName: 'MacBook' }), 'MacBook');
    assert.equal(getResolvedDeviceName({ roomAlias: null, name: 'Pixel 9' }), 'Pixel 9');
    assert.equal(getResolvedDeviceName({}), 'Office Device');
  });

  it('sanitizes alias input by stripping control characters and capping to 40 chars', () => {
    assert.equal(sanitizeAliasInput('QA\x00 iPad\r\n'), 'QA iPad');
    assert.equal(sanitizeAliasInput('X'.repeat(60)), 'X'.repeat(40));
  });

  it('resolves next roomAlias and resets to null when cleared or matching lastKnownName', () => {
    assert.equal(resolveNextRoomAlias('Studio Mac', 'MacBook Pro'), 'Studio Mac');
    assert.equal(resolveNextRoomAlias('  Studio Mac  ', 'MacBook Pro'), 'Studio Mac');
    assert.equal(resolveNextRoomAlias('MacBook Pro', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('  MacBook Pro  ', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('   ', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('', 'MacBook Pro'), null);
  });

  it('marks online roomDirectory entries offline and preserves reference when already offline', () => {
    const now = 1_700_000_000_000;
    const mixed: RoomDirectoryEntry[] = [
      {
        deviceId: 'dev_1',
        roomAlias: 'Desk Mac',
        isPinned: true,
        lastKnownName: 'MacBook',
        os: 'macOS',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'dev_2',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Pixel 9',
        os: 'Android',
        lastSeenAt: now - 60_000,
        isOnline: false,
      },
    ];

    const offline = markRoomDirectoryOffline(mixed);
    assert.notEqual(offline, mixed);
    assert.equal(offline[0].isOnline, false);
    assert.equal(offline[1].isOnline, false);
    assert.equal(offline[1], mixed[1]);

    // Calling again on already-offline array returns same reference
    assert.equal(markRoomDirectoryOffline(offline), offline);
  });

  it('formats relative lastSeenAt timestamps cleanly in English and localized catalogs', async () => {
    const now = 1_700_000_000_000;
    assert.equal(formatLastSeen(now - 10_000, now), 'just now');
    assert.equal(formatLastSeen(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatLastSeen(now - 3 * 3_600_000, now), '3h ago');
    assert.equal(formatLastSeen(now - 26 * 3_600_000, now), 'yesterday');
    assert.equal(formatLastSeen(now - 4 * 86_400_000, now), '4d ago');

    await Promise.all([
      loadLocaleCatalog('en'),
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ja'),
      loadLocaleCatalog('ar'),
    ]);

    assert.equal(formatLastSeen(0, now, 'es'), 'recientemente');
    assert.equal(formatLastSeen(now - 10_000, now, 'es'), 'justo ahora');
    assert.equal(formatLastSeen(now - 5 * 60_000, now, 'es'), 'hace 5 min');
    assert.equal(formatLastSeen(now - 3 * 3_600_000, now, 'ja'), '3時間前');
    assert.equal(formatLastSeen(now - 26 * 3_600_000, now, 'ja'), '昨日');
    assert.equal(formatLastSeen(now - 4 * 86_400_000, now, 'ar'), 'منذ 4 ي');
  });

  it('supports deferred removal cancellation, timer expiration, reconciliation, and flush', async () => {
    assert.equal(ROOM_DIRECTORY_UNDO_WINDOW_MS, 5000);
    const now = 1_700_000_000_000;
    const entryA: RoomDirectoryEntry = {
      deviceId: 'dev_a',
      roomAlias: 'QA iPad',
      isPinned: true,
      lastKnownName: 'iPad',
      os: 'iOS',
      lastSeenAt: now,
      isOnline: false,
    };
    const entryB: RoomDirectoryEntry = {
      deviceId: 'dev_b',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9',
      os: 'Android',
      lastSeenAt: now,
      isOnline: true,
    };

    const committed: string[] = [];
    const flushed: string[] = [];
    const queue = createDeferredRemovalQueue({
      delayMs: 30,
      onCommit: (deviceId) => {
        committed.push(deviceId);
      },
      onFlush: (deviceId) => {
        flushed.push(deviceId);
      },
    });

    // 1. Schedule and cancel before timer expires -> no commit
    assert.equal(queue.schedule(entryA), true);
    assert.equal(queue.schedule(entryA), false);
    assert.equal(queue.has('dev_a'), true);

    // Reconcile incoming server update while pending: entryA stays hidden, snapshot updates
    const updatedA: RoomDirectoryEntry = { ...entryA, lastSeenAt: now + 5000 };
    const reconciled = queue.reconcile([updatedA, entryB]);
    assert.deepEqual(
      reconciled.map((e) => e.deviceId),
      ['dev_b']
    );

    const restored = queue.cancel('dev_a');
    assert.deepEqual(restored, updatedA);
    assert.equal(queue.has('dev_a'), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(committed, []);

    // Restore helper avoids duplicates
    const afterRestore = restoreRemovedRoomDirectoryEntry([entryB], restored!);
    assert.equal(afterRestore.length, 2);
    assert.equal(restoreRemovedRoomDirectoryEntry(afterRestore, restored!).length, 2);

    // 2. Schedule and let timer expire -> commits once
    assert.equal(queue.schedule(entryA), true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(committed, ['dev_a']);
    assert.equal(queue.has('dev_a'), false);

    // 3. FlushAll immediately flushes pending removals without waiting for timer
    assert.equal(queue.schedule(entryB), true);
    assert.deepEqual(Array.from(queue.getPendingIds()), ['dev_b']);
    assert.deepEqual(
      queue.reconcile([entryA, entryB]).map((e) => e.deviceId),
      ['dev_a']
    );
    assert.equal(queue.flushAll(), 1);
    assert.deepEqual(flushed, ['dev_b']);
    assert.equal(queue.has('dev_b'), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(committed, ['dev_a']);
  });

  it('tracks multiple pending removals, notifies onChange, and supports single or bulk cancellation', async () => {
    const now = 1_700_000_000_000;
    const entryA: RoomDirectoryEntry = {
      deviceId: 'dev_a',
      roomAlias: 'Studio iPad',
      isPinned: false,
      lastKnownName: 'iPad',
      os: 'iOS',
      lastSeenAt: now,
      isOnline: false,
    };
    const entryB: RoomDirectoryEntry = {
      deviceId: 'dev_b',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 8 Pro',
      os: 'Android',
      lastSeenAt: now,
      isOnline: false,
    };

    const snapshots: string[][] = [];
    const committed: string[] = [];
    const queue = createDeferredRemovalQueue({
      delayMs: 40,
      onCommit: (deviceId) => {
        committed.push(deviceId);
      },
      onChange: (entries) => {
        snapshots.push(entries.map((entry) => entry.deviceId));
      },
    });

    assert.equal(queue.schedule(entryA), true);
    assert.equal(queue.schedule(entryB), true);
    assert.deepEqual(
      queue.getPendingEntries().map((entry) => entry.deviceId),
      ['dev_a', 'dev_b']
    );

    // Cancelling only the first device leaves the second pending and commits only the second
    const restoredA = queue.cancel('dev_a');
    assert.equal(restoredA?.deviceId, 'dev_a');
    assert.deepEqual(
      queue.getPendingEntries().map((entry) => entry.deviceId),
      ['dev_b']
    );

    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.deepEqual(committed, ['dev_b']);
    assert.deepEqual(queue.getPendingEntries(), []);

    // Bulk cancelAll restores both entries and prevents commits
    assert.equal(queue.schedule(entryA), true);
    assert.equal(queue.schedule(entryB), true);
    const restoredAll = queue.cancelAll();
    assert.deepEqual(
      restoredAll.map((entry) => entry.deviceId),
      ['dev_a', 'dev_b']
    );
    assert.deepEqual(queue.getPendingEntries(), []);

    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.deepEqual(committed, ['dev_b']);
    assert.deepEqual(snapshots, [
      ['dev_a'],
      ['dev_a', 'dev_b'],
      ['dev_b'],
      [],
      ['dev_a'],
      ['dev_a', 'dev_b'],
      [],
    ]);
  });

  it('pauses, resumes, pins, commits immediately, and flushes pinned entries without timer drift', async () => {
    const now = 1_700_000_000_000;
    const entryA: RoomDirectoryEntry = {
      deviceId: 'dev_pause_a',
      roomAlias: 'iPad Air',
      isPinned: false,
      lastKnownName: 'iPad Air',
      os: 'iOS',
      lastSeenAt: now,
      isOnline: false,
    };
    const entryB: RoomDirectoryEntry = {
      deviceId: 'dev_pause_b',
      roomAlias: 'Pixel 9',
      isPinned: false,
      lastKnownName: 'Pixel 9',
      os: 'Android',
      lastSeenAt: now,
      isOnline: false,
    };

    const committed: string[] = [];
    const flushed: string[] = [];
    const queue = createDeferredRemovalQueue({
      delayMs: 80,
      onCommit: (deviceId) => {
        committed.push(deviceId);
      },
      onFlush: (deviceId) => {
        flushed.push(deviceId);
      },
    });

    assert.equal(queue.schedule(entryA), true);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Pause prevents commit even after waiting longer than the original delayMs
    queue.pauseAll();
    assert.equal(queue.isPaused(), true);
    const remainingWhenPaused = queue.getRemainingMs('dev_pause_a');
    assert.ok(remainingWhenPaused !== null && remainingWhenPaused > 0 && remainingWhenPaused <= 80);

    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.deepEqual(committed, []);
    assert.equal(queue.has('dev_pause_a'), true);

    // Pinning keeps entry from committing even after resumeAll
    queue.setPinned(true);
    assert.equal(queue.isPinned(), true);
    queue.resumeAll();
    assert.equal(queue.isPaused(), false);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.deepEqual(committed, []);
    assert.equal(queue.has('dev_pause_a'), true);

    // Unpinning while unpaused resumes the remaining timer and commits
    queue.setPinned(false);
    assert.equal(queue.isPinned(), false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(committed, ['dev_pause_a']);
    assert.equal(queue.has('dev_pause_a'), false);

    // commitNow immediately commits a pinned entry
    assert.equal(queue.schedule(entryA), true);
    queue.setPinned(true);
    assert.equal(queue.commitNow('dev_pause_a'), true);
    assert.deepEqual(committed, ['dev_pause_a', 'dev_pause_a']);
    assert.equal(queue.has('dev_pause_a'), false);

    // flushAll flushes pinned entries on page unload
    assert.equal(queue.schedule(entryB), true);
    queue.setPinned(true);
    assert.equal(queue.flushAll(), 1);
    assert.deepEqual(flushed, ['dev_pause_b']);
    assert.equal(queue.isPinned(), false);
  });

  it('partitions pinned and other devices with online peers first and offline sorted by lastSeenAt', () => {
    const now = 1_700_000_000_000;
    const entries: RoomDirectoryEntry[] = [
      {
        deviceId: 'self',
        roomAlias: 'My Host',
        isPinned: true,
        lastKnownName: 'Host Mac',
        os: 'macOS',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'pin_off',
        roomAlias: 'Lobby iPad',
        isPinned: true,
        lastKnownName: 'iPad',
        os: 'iOS',
        lastSeenAt: now - 3 * 3_600_000,
        isOnline: false,
      },
      {
        deviceId: 'pin_on_b',
        roomAlias: 'QA Pixel 9',
        isPinned: true,
        lastKnownName: 'Android Device',
        os: 'Android',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'pin_on_a',
        roomAlias: 'Conference Mac',
        isPinned: true,
        lastKnownName: 'MacBook',
        os: 'macOS',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'other_off',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Guest iPhone',
        os: 'iOS',
        lastSeenAt: now - 26 * 3_600_000,
        isOnline: false,
      },
      {
        deviceId: 'other_on',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Windows PC',
        os: 'Windows',
        lastSeenAt: now,
        isOnline: true,
      },
    ];

    const result = partitionRoomDirectory(entries, { excludeDeviceId: 'self' });
    assert.equal(result.onlineCount, 3);
    assert.equal(result.offlineCount, 2);
    assert.equal(result.totalCount, 5);
    assert.deepEqual(
      result.pinned.map((d) => d.deviceId),
      ['pin_on_a', 'pin_on_b', 'pin_off']
    );
    assert.deepEqual(
      result.others.map((d) => d.deviceId),
      ['other_on', 'other_off']
    );
  });
});
