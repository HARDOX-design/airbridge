import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLastSeen,
  getResolvedDeviceName,
  partitionRoomDirectory,
  sanitizeAliasInput,
  type RoomDirectoryEntry,
} from '../src/utils/roomDirectory.ts';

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

  it('formats relative lastSeenAt timestamps cleanly', () => {
    const now = 1_700_000_000_000;
    assert.equal(formatLastSeen(now - 10_000, now), 'just now');
    assert.equal(formatLastSeen(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatLastSeen(now - 3 * 3_600_000, now), '3h ago');
    assert.equal(formatLastSeen(now - 26 * 3_600_000, now), 'yesterday');
    assert.equal(formatLastSeen(now - 4 * 86_400_000, now), '4d ago');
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
