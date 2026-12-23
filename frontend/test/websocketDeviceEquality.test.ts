import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import { createDeferredRemovalQueue, type RoomDirectoryEntry } from '../src/utils/roomDirectory.ts';
import type { ConnectedDevice } from '../src/hooks/useWebSocket.ts';

function makeDevice(overrides: Partial<ConnectedDevice> = {}): ConnectedDevice {
  return {
    id: 'dev_peer_1',
    name: 'Pixel 9',
    roomAlias: 'Studio Phone',
    isPinned: false,
    os: 'Android',
    deviceType: 'mobile',
    ip: '192.168.1.42',
    connectedAt: 1_700_000_000_000,
    lastSeen: 1_700_000_005_000,
    lastSeenAt: 1_700_000_005_000,
    battery: { level: 82, charging: false },
    ...overrides,
  };
}

function makeDirectoryEntry(overrides: Partial<RoomDirectoryEntry> = {}): RoomDirectoryEntry {
  return {
    deviceId: 'dev_peer_1',
    roomAlias: 'Studio Phone',
    isPinned: false,
    lastKnownName: 'Pixel 9',
    os: 'Android',
    lastSeenAt: 1_700_000_005_000,
    isOnline: true,
    battery: { level: 82, charging: false },
    ip: '192.168.1.42',
    ...overrides,
  };
}

describe('useWebSocket device and roomDirectory equality guards', () => {
  let vite: ViteDevServer;
  let wsMod: typeof import('../src/hooks/useWebSocket.ts');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    wsMod = (await vite.ssrLoadModule(
      '/src/hooks/useWebSocket.ts'
    )) as typeof import('../src/hooks/useWebSocket.ts');
  });

  after(async () => {
    await vite.close();
  });

  it('calls setDevices, setRoomDirectory, and replaceCachedDevices only once for identical init/devices_update snapshots', () => {
    const devicesRef = { current: [] as ConnectedDevice[] };
    const roomDirectoryRef = { current: [] as RoomDirectoryEntry[] };
    const prevOnlinePeerIds = new Set<string>();

    let setDevicesCalls = 0;
    let replaceCachedDevicesCalls = 0;
    let flushOutboxCalls = 0;
    let setRoomDirectoryCalls = 0;

    const applySnapshot = (rawDevices: ConnectedDevice[], rawDirectory: RoomDirectoryEntry[]) => {
      const devResult = wsMod.applyDeviceSnapshotUpdate(rawDevices, {
        devicesRef,
        setDevices: () => {
          setDevicesCalls += 1;
        },
        replaceCachedDevices: () => {
          replaceCachedDevicesCalls += 1;
        },
        flushOutboxForDevices: (devs) => {
          flushOutboxCalls += 1;
          prevOnlinePeerIds.clear();
          for (const d of devs) {
            if (d.id !== 'dev_self') prevOnlinePeerIds.add(d.id);
          }
        },
        hasPendingOutbox: () => false,
        myDeviceId: 'dev_self',
        prevOnlinePeerIds,
      });

      const dirResult = wsMod.applyRoomDirectoryUpdate(rawDirectory, {
        deferredRemovalQueue: null,
        roomDirectoryRef,
        setRoomDirectory: () => {
          setRoomDirectoryCalls += 1;
        },
      });

      return { devResult, dirResult };
    };

    // First snapshot (e.g. init)
    const first = applySnapshot([makeDevice()], [makeDirectoryEntry()]);
    assert.equal(first.devResult.changed, true);
    assert.equal(first.dirResult.changed, true);
    assert.equal(setDevicesCalls, 1);
    assert.equal(replaceCachedDevicesCalls, 1);
    assert.equal(setRoomDirectoryCalls, 1);
    assert.equal(flushOutboxCalls, 1);

    // Duplicate snapshot (e.g. reconnect init or duplicate devices_update) with fresh object references
    const second = applySnapshot([makeDevice()], [makeDirectoryEntry()]);
    assert.equal(second.devResult.changed, false);
    assert.equal(second.dirResult.changed, false);
    assert.equal(setDevicesCalls, 1);
    assert.equal(replaceCachedDevicesCalls, 1);
    assert.equal(setRoomDirectoryCalls, 1);
    assert.equal(flushOutboxCalls, 1);
  });

  it('detects changes to battery, roomAlias, isPinned, name, os, deviceType, ip, connectedAt, lastSeen, and lastSeenAt on ConnectedDevice', () => {
    const mutations: Array<{ label: string; override: Partial<ConnectedDevice> }> = [
      { label: 'battery.level', override: { battery: { level: 81, charging: false } } },
      { label: 'battery.charging', override: { battery: { level: 82, charging: true } } },
      { label: 'battery null', override: { battery: null } },
      { label: 'roomAlias', override: { roomAlias: 'Desk Phone' } },
      { label: 'isPinned', override: { isPinned: true } },
      { label: 'name', override: { name: 'Pixel 9 Pro' } },
      { label: 'os', override: { os: 'iOS' } },
      { label: 'deviceType', override: { deviceType: 'tablet' } },
      { label: 'ip', override: { ip: '192.168.1.99' } },
      { label: 'connectedAt', override: { connectedAt: 1_700_000_009_000 } },
      { label: 'lastSeen', override: { lastSeen: 1_700_000_010_000 } },
      { label: 'lastSeenAt', override: { lastSeenAt: 1_700_000_011_000 } },
    ];

    for (const { label, override } of mutations) {
      const devicesRef = { current: [makeDevice()] };
      let setDevicesCalls = 0;
      let replaceCachedDevicesCalls = 0;

      const result = wsMod.applyDeviceSnapshotUpdate([makeDevice(override)], {
        devicesRef,
        setDevices: () => {
          setDevicesCalls += 1;
        },
        replaceCachedDevices: () => {
          replaceCachedDevicesCalls += 1;
        },
        flushOutboxForDevices: () => {},
        hasPendingOutbox: () => false,
        myDeviceId: 'dev_self',
        prevOnlinePeerIds: new Set(['dev_peer_1']),
      });

      assert.equal(result.changed, true, `Expected change detected for ${label}`);
      assert.equal(setDevicesCalls, 1, `Expected setDevices called for ${label}`);
      assert.equal(
        replaceCachedDevicesCalls,
        1,
        `Expected replaceCachedDevices called for ${label}`
      );
    }
  });

  it('detects changes to battery, roomAlias, isPinned, isOnline, lastKnownName, os, ip, and lastSeenAt on RoomDirectoryEntry', () => {
    const mutations: Array<{ label: string; override: Partial<RoomDirectoryEntry> }> = [
      { label: 'battery.level', override: { battery: { level: 55, charging: false } } },
      { label: 'battery.charging', override: { battery: { level: 82, charging: true } } },
      { label: 'roomAlias', override: { roomAlias: 'QA Phone' } },
      { label: 'isPinned', override: { isPinned: true } },
      { label: 'isOnline', override: { isOnline: false } },
      { label: 'lastKnownName', override: { lastKnownName: 'Pixel 9 XL' } },
      { label: 'os', override: { os: 'Linux' } },
      { label: 'ip', override: { ip: '192.168.1.77' } },
      { label: 'lastSeenAt', override: { lastSeenAt: 1_700_000_999_000 } },
    ];

    for (const { label, override } of mutations) {
      const roomDirectoryRef = { current: [makeDirectoryEntry()] };
      let setRoomDirectoryCalls = 0;

      const result = wsMod.applyRoomDirectoryUpdate([makeDirectoryEntry(override)], {
        deferredRemovalQueue: null,
        roomDirectoryRef,
        setRoomDirectory: () => {
          setRoomDirectoryCalls += 1;
        },
      });

      assert.equal(result.changed, true, `Expected roomDirectory change detected for ${label}`);
      assert.equal(setRoomDirectoryCalls, 1, `Expected setRoomDirectory called for ${label}`);
    }
  });

  it('reconciles deferredRemovalQueue before running the roomDirectory equality check', () => {
    const entryA = makeDirectoryEntry({ deviceId: 'dev_a', lastKnownName: 'Alpha' });
    const entryB = makeDirectoryEntry({ deviceId: 'dev_b', lastKnownName: 'Beta' });
    const queue = createDeferredRemovalQueue({
      delayMs: 60_000,
      onCommit: () => {},
    });

    try {
      queue.schedule(entryB);
      const roomDirectoryRef = { current: [entryA] };
      let setRoomDirectoryCalls = 0;

      // Incoming snapshot still includes dev_b, which queue.reconcile filters out -> equals [entryA]
      const result = wsMod.applyRoomDirectoryUpdate([makeDirectoryEntry({ deviceId: 'dev_a', lastKnownName: 'Alpha' }), entryB], {
        deferredRemovalQueue: queue,
        roomDirectoryRef,
        setRoomDirectory: () => {
          setRoomDirectoryCalls += 1;
        },
      });

      assert.equal(result.changed, false);
      assert.equal(setRoomDirectoryCalls, 0);
      assert.equal(roomDirectoryRef.current.length, 1);
      assert.equal(roomDirectoryRef.current[0].deviceId, 'dev_a');
    } finally {
      queue.cancel('dev_b');
    }
  });

  it('continues calling flushOutboxForDevices when pending outbox items exist or online peer IDs change', () => {
    const device = makeDevice();
    const devicesRef = { current: [device] };
    let setDevicesCalls = 0;
    let replaceCachedDevicesCalls = 0;
    let flushOutboxCalls = 0;

    // Unchanged devices, but pending outbox exists -> still flushes outbox without updating state/IDB
    const pendingResult = wsMod.applyDeviceSnapshotUpdate([makeDevice()], {
      devicesRef,
      setDevices: () => {
        setDevicesCalls += 1;
      },
      replaceCachedDevices: () => {
        replaceCachedDevicesCalls += 1;
      },
      flushOutboxForDevices: () => {
        flushOutboxCalls += 1;
      },
      hasPendingOutbox: () => true,
      myDeviceId: 'dev_self',
      prevOnlinePeerIds: new Set(['dev_peer_1']),
    });

    assert.equal(pendingResult.changed, false);
    assert.equal(setDevicesCalls, 0);
    assert.equal(replaceCachedDevicesCalls, 0);
    assert.equal(flushOutboxCalls, 1);

    // Unchanged devices, no pending outbox, but prevOnlinePeerIds differs -> still flushes outbox
    const idsChangedResult = wsMod.applyDeviceSnapshotUpdate([makeDevice()], {
      devicesRef,
      setDevices: () => {
        setDevicesCalls += 1;
      },
      replaceCachedDevices: () => {
        replaceCachedDevicesCalls += 1;
      },
      flushOutboxForDevices: () => {
        flushOutboxCalls += 1;
      },
      hasPendingOutbox: () => false,
      myDeviceId: 'dev_self',
      prevOnlinePeerIds: new Set(),
    });

    assert.equal(idsChangedResult.changed, false);
    assert.equal(setDevicesCalls, 0);
    assert.equal(replaceCachedDevicesCalls, 0);
    assert.equal(flushOutboxCalls, 2);
  });
});
