import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatRingToastMessage,
  getConnectedMobilePeers,
  resolveRingDeviceOs,
  shouldRingCurrentDevice,
} from '../src/utils/ringDevice.ts';
import {
  RING_ALL_MOBILE_VALUE,
  buildRingDeviceArgs,
  getMobileRingTarget,
  isMobileDeviceOs,
  resolvePeerChatHeaderActions,
  resolvePeerChatRingAction,
  resolveSelectedRingTargetId,
} from '../src/utils/targetedRing.ts';
import {
  buildRingPickerPeers,
  getVaultDownloadFilename,
  getVaultItemActionKinds,
  shouldOpenVaultSubmenu,
  shouldPopPaletteView,
  shouldShowPingHostAction,
  shouldShowRingAllMobile,
} from '../src/utils/commandPalette.ts';
import type { PeerPreference } from '../src/utils/peerPreferences.ts';
import { formatShortDeviceTag } from '../src/utils/verificationCode.ts';

describe('ringDevice utilities & iOS/targetDeviceId matching', () => {
  it('classifies Android, iOS, macOS, and browser correctly', () => {
    assert.equal(resolveRingDeviceOs({ isAndroid: true, isIOS: false, isMac: false }), 'android');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: true, isMac: false }), 'ios');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: false, isMac: true }), 'mac');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: false, isMac: false }), 'browser');
  });

  it('matches targetDeviceId exclusively when provided', () => {
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        targetDeviceId: 'dev-iphone-1',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );

    // Another iOS device must NOT ring when targetDeviceId belongs to a different peer
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        targetDeviceId: 'dev-iphone-1',
        myDeviceId: 'dev-ipad-2',
        myRingOs: 'ios',
      }),
      false
    );

    // Even target: 'all' must respect targetDeviceId when present
    assert.equal(
      shouldRingCurrentDevice({
        target: 'all',
        targetDeviceId: 'dev-pixel-1',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      false
    );
  });

  it('rings both Android and iOS peers when target is mobile and no targetDeviceId is set', () => {
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        targetDeviceId: null,
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        targetDeviceId: undefined,
        myDeviceId: 'dev-pixel-1',
        myRingOs: 'android',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        myDeviceId: 'dev-mac-1',
        myRingOs: 'mac',
      }),
      false
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'all',
        myDeviceId: 'dev-browser-1',
        myRingOs: 'browser',
      }),
      true
    );
  });

  it('formats ring toast messages for targeted devices and broadcast targets', () => {
    assert.equal(formatRingToastMessage('ios', 'iPhone 15 Pro'), 'Ringing iPhone 15 Pro...');
    assert.equal(formatRingToastMessage('mobile'), 'Ringing mobile devices...');
    assert.equal(formatRingToastMessage('android'), 'Ringing Android Device...');
    assert.equal(formatRingToastMessage('ios'), 'Ringing iOS Device...');
    assert.equal(formatRingToastMessage('mac'), 'Ringing Host Device...');
    assert.equal(formatRingToastMessage('all'), 'Ringing all devices...');
  });

  it('filters connected mobile peers excluding self and desktop devices', () => {
    const devices = [
      { id: 'host-1', name: 'MacBook Pro', os: 'macOS' },
      { id: 'peer-ios', name: 'iPhone 16', os: 'iOS' },
      { id: 'peer-android', name: 'Pixel 9', os: 'Android' },
      { id: 'peer-win', name: 'Work PC', os: 'Windows' },
    ];
    assert.deepEqual(
      getConnectedMobilePeers(devices, 'host-1').map((d) => d.id),
      ['peer-ios', 'peer-android']
    );
    assert.deepEqual(
      getConnectedMobilePeers(devices, 'peer-ios').map((d) => d.id),
      ['peer-android']
    );
  });
});

describe('Command Palette sub-action & navigation helpers', () => {
  it('opens sub-menu for .abenc files with decrypt first and raw download second', () => {
    const encrypted = { name: 'secret-notes.pdf.abenc', size: 2048, path: '/api/download/secret-notes.pdf.abenc' };
    assert.equal(shouldOpenVaultSubmenu(encrypted), true);
    assert.deepEqual(getVaultItemActionKinds(encrypted), ['decrypt', 'download-raw']);
    assert.equal(getVaultDownloadFilename(encrypted), 'secret-notes.pdf.abenc');
  });

  it('opens sub-menu for folders with browse first and .zip download second', () => {
    const folder = { name: 'DesignAssets', size: 12000, path: '/api/download/DesignAssets', isDirectory: true };
    assert.equal(shouldOpenVaultSubmenu(folder), true);
    assert.deepEqual(getVaultItemActionKinds(folder), ['browse-folder', 'download-zip']);
    assert.equal(getVaultDownloadFilename(folder), 'DesignAssets.zip');
  });

  it('offers download and preview for previewable files, and direct download for non-previewable files', () => {
    const image = { name: 'mockup.png', size: 4096, path: '/api/download/mockup.png' };
    assert.equal(shouldOpenVaultSubmenu(image), true);
    assert.deepEqual(getVaultItemActionKinds(image), ['download', 'preview']);

    const archive = { name: 'backup.tar.gz', size: 8192, path: '/api/download/backup.tar.gz' };
    assert.equal(shouldOpenVaultSubmenu(archive), false);
    assert.deepEqual(getVaultItemActionKinds(archive), ['download']);
  });

  it('pops sub-view on Backspace only when in a sub-view with an empty query', () => {
    assert.equal(shouldPopPaletteView({ kind: 'root' }, ''), false);
    assert.equal(shouldPopPaletteView({ kind: 'ring-picker' }, ''), true);
    assert.equal(shouldPopPaletteView({ kind: 'ring-picker' }, 'iph'), false);
    assert.equal(
      shouldPopPaletteView(
        { kind: 'vault-item', file: { name: 'a.abenc', size: 10, path: '/api/download/a.abenc' } },
        ''
      ),
      true
    );
  });

  it('gates ring-all-mobile on non-empty mobileDevices and gates act-ping behind !isHost', () => {
    assert.equal(shouldShowRingAllMobile([]), false);
    assert.equal(shouldShowRingAllMobile([{ id: 'dev-1' }]), true);
    assert.equal(shouldShowPingHostAction(true), false);
    assert.equal(shouldShowPingHostAction(false), true);
  });

  it('resolves local nicknames and room aliases and sorts favorited mobile peers first in ring picker', () => {
    const mobileDevices = [
      { id: 'peer-a', name: 'Android Phone', os: 'Android' },
      { id: 'peer-z', name: 'Zeta iPhone', os: 'iOS' },
      { id: 'peer-b', name: 'Beta Phone', os: 'Android' },
    ];
    const peerPreferences: Record<string, PeerPreference> = {
      'peer-z': {
        deviceId: 'peer-z',
        isFavorite: true,
        nickname: 'Personal iPhone',
        lastKnownName: 'Zeta iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 1000,
      },
      'peer-b': {
        deviceId: 'peer-b',
        isFavorite: true,
        nickname: 'QA Pixel',
        lastKnownName: 'Beta Phone',
        lastKnownOs: 'Android',
        pinnedAt: 200,
        lastSeenAt: 1000,
      },
    };
    const roomDirectory = [
      {
        deviceId: 'peer-a',
        roomAlias: 'Demo Android',
        lastKnownName: 'Android Phone',
        isPinned: false,
      },
    ];

    const resolved = buildRingPickerPeers(mobileDevices, peerPreferences, roomDirectory);
    assert.deepEqual(
      resolved.map((entry) => ({
        id: entry.device.id,
        displayName: entry.displayName,
        rawName: entry.rawName,
      })),
      [
        { id: 'peer-z', displayName: 'Personal iPhone', rawName: 'Zeta iPhone' },
        { id: 'peer-b', displayName: 'QA Pixel', rawName: 'Beta Phone' },
        { id: 'peer-a', displayName: 'Demo Android', rawName: 'Android Phone' },
      ]
    );
  });

  it('appends deterministic #XXXX collision tags in ring picker when mobile peers share a case-insensitive display name', () => {
    const mobileDevices = [
      { id: 'peer-pixel-a', name: 'Pixel 9', os: 'Android' },
      { id: 'peer-pixel-b', name: 'pixel 9', os: 'Android' },
      { id: 'peer-iphone-1', name: 'iPhone 16', os: 'iOS' },
    ];

    const resolved = buildRingPickerPeers(mobileDevices);
    const byId = new Map(resolved.map((entry) => [entry.device.id, entry]));

    const tagA = formatShortDeviceTag('peer-pixel-a');
    const tagB = formatShortDeviceTag('peer-pixel-b');
    assert.notEqual(tagA, tagB);
    assert.equal(byId.get('peer-pixel-a')?.displayName, `Pixel 9 #${tagA}`);
    assert.equal(byId.get('peer-pixel-a')?.collisionTag, tagA);
    assert.equal(byId.get('peer-pixel-b')?.displayName, `pixel 9 #${tagB}`);
    assert.equal(byId.get('peer-pixel-b')?.collisionTag, tagB);
    assert.equal(byId.get('peer-iphone-1')?.displayName, 'iPhone 16');
    assert.equal(byId.get('peer-iphone-1')?.collisionTag, '');
  });
});

describe('Targeted device ringing across Remote Tools, Header, and Peer Chat', () => {
  const samplePeers = buildRingPickerPeers(
    [
      { id: 'peer-ios-1', name: 'iPhone 16 Pro', os: 'iOS' },
      { id: 'peer-android-1', name: 'Pixel 9', os: 'Android' },
    ],
    {
      'peer-ios-1': {
        deviceId: 'peer-ios-1',
        isFavorite: true,
        nickname: 'Work iPhone',
        lastKnownName: 'iPhone 16 Pro',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 1000,
      },
    }
  );

  it('classifies mobile OS and maps to ios/android ring targets', () => {
    assert.equal(isMobileDeviceOs('iOS'), true);
    assert.equal(isMobileDeviceOs('Android'), true);
    assert.equal(isMobileDeviceOs('macOS'), false);
    assert.equal(isMobileDeviceOs('Windows'), false);
    assert.equal(isMobileDeviceOs(undefined), false);
    assert.equal(getMobileRingTarget('iOS'), 'ios');
    assert.equal(getMobileRingTarget('Android'), 'android');
  });

  it('defaults selector to the first connected mobile peer and builds targeted payloads', () => {
    const effectiveId = resolveSelectedRingTargetId('', samplePeers);
    assert.equal(effectiveId, 'peer-ios-1');
    assert.deepEqual(buildRingDeviceArgs(effectiveId, samplePeers), {
      target: 'ios',
      targetDeviceId: 'peer-ios-1',
      targetLabel: 'Work iPhone',
    });

    assert.deepEqual(buildRingDeviceArgs('peer-android-1', samplePeers), {
      target: 'android',
      targetDeviceId: 'peer-android-1',
      targetLabel: 'Pixel 9',
    });
  });

  it('falls back to the next connected mobile peer or Ring all when the selected peer disconnects', () => {
    const remainingPeers = samplePeers.slice(1);
    const nextId = resolveSelectedRingTargetId('peer-ios-1', remainingPeers);
    assert.equal(nextId, 'peer-android-1');
    assert.deepEqual(buildRingDeviceArgs(nextId, remainingPeers), {
      target: 'android',
      targetDeviceId: 'peer-android-1',
      targetLabel: 'Pixel 9',
    });

    // When all mobile peers disconnect, fall back to RING_ALL_MOBILE_VALUE instead of sending a stale ID
    const emptyId = resolveSelectedRingTargetId('peer-android-1', []);
    assert.equal(emptyId, RING_ALL_MOBILE_VALUE);
    assert.deepEqual(buildRingDeviceArgs(emptyId, []), { target: 'mobile' });
  });

  it('preserves explicit Ring all mobile devices selection', () => {
    const effectiveId = resolveSelectedRingTargetId(RING_ALL_MOBILE_VALUE, samplePeers);
    assert.equal(effectiveId, RING_ALL_MOBILE_VALUE);
    assert.deepEqual(buildRingDeviceArgs(effectiveId, samplePeers), {
      target: 'mobile',
    });
  });

  it('scopes PeerChat ring button to active online mobile DM peer and disables for offline or desktop DMs', () => {
    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: false,
        hasMobilePeer: true,
        selectedChannel: { id: 'peer-ios-1', os: 'iOS', isOnline: true },
        selectedPeerName: 'Work iPhone',
      }),
      {
        disabled: false,
        isTargeted: true,
        args: {
          target: 'ios',
          targetDeviceId: 'peer-ios-1',
          targetLabel: 'Work iPhone',
        },
      }
    );

    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: false,
        hasMobilePeer: true,
        selectedChannel: { id: 'peer-android-1', os: 'Android', isOnline: true },
        selectedPeerName: 'Pixel 9',
      }),
      {
        disabled: false,
        isTargeted: true,
        args: {
          target: 'android',
          targetDeviceId: 'peer-android-1',
          targetLabel: 'Pixel 9',
        },
      }
    );

    // Offline mobile DM peer: must disable instead of broadcasting to other mobile peers
    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: false,
        hasMobilePeer: true,
        selectedChannel: { id: 'peer-ios-1', os: 'iOS', isOnline: false },
        selectedPeerName: 'Work iPhone',
      }),
      {
        disabled: true,
        isTargeted: false,
        args: null,
      }
    );

    // Online desktop DM peer: must disable instead of broadcasting to mobile peers
    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: false,
        hasMobilePeer: true,
        selectedChannel: { id: 'peer-win-1', os: 'Windows', isOnline: true },
        selectedPeerName: 'Work PC',
      }),
      {
        disabled: true,
        isTargeted: false,
        args: null,
      }
    );

    // Broadcast channel: keeps explicit mobile broadcast when a mobile peer is online
    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: true,
        hasMobilePeer: true,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        disabled: false,
        isTargeted: false,
        args: { target: 'mobile' },
      }
    );

    assert.deepEqual(
      resolvePeerChatRingAction({
        isBroadcastChannel: true,
        hasMobilePeer: false,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        disabled: true,
        isTargeted: false,
        args: null,
      }
    );
  });

  it('exposes unified PeerChat Ring and Ping Host actions without caller OS gating', () => {
    // Non-host peer (e.g. Linux or mobile) in online mobile DM sees both targeted Ring and Ping Host
    assert.deepEqual(
      resolvePeerChatHeaderActions({
        isHost: false,
        isConnected: true,
        isBroadcastChannel: false,
        hasMobilePeer: true,
        selectedChannel: { id: 'peer-ios-1', os: 'iOS', isOnline: true },
        selectedPeerName: 'Work iPhone',
      }),
      {
        showRing: true,
        ring: {
          disabled: false,
          isTargeted: true,
          args: {
            target: 'ios',
            targetDeviceId: 'peer-ios-1',
            targetLabel: 'Work iPhone',
          },
        },
        showPingHost: true,
        pingHostDisabled: false,
      }
    );

    // Non-host peer in room broadcast with mobile peers sees both mobile broadcast Ring and Ping Host
    assert.deepEqual(
      resolvePeerChatHeaderActions({
        isHost: false,
        isConnected: true,
        isBroadcastChannel: true,
        hasMobilePeer: true,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        showRing: true,
        ring: {
          disabled: false,
          isTargeted: false,
          args: { target: 'mobile' },
        },
        showPingHost: true,
        pingHostDisabled: false,
      }
    );

    // Non-host peer with no mobile peers still sees Ping Host while keeping toolbar compact
    assert.deepEqual(
      resolvePeerChatHeaderActions({
        isHost: false,
        isConnected: true,
        isBroadcastChannel: true,
        hasMobilePeer: false,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        showRing: false,
        ring: {
          disabled: true,
          isTargeted: false,
          args: null,
        },
        showPingHost: true,
        pingHostDisabled: false,
      }
    );

    // Disconnected non-host peer disables both Ring and Ping Host
    assert.deepEqual(
      resolvePeerChatHeaderActions({
        isHost: false,
        isConnected: false,
        isBroadcastChannel: true,
        hasMobilePeer: true,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        showRing: true,
        ring: {
          disabled: true,
          isTargeted: false,
          args: null,
        },
        showPingHost: true,
        pingHostDisabled: true,
      }
    );

    // Host sees Ring (never Ping Host), disabled when disconnected or no mobile peers
    assert.deepEqual(
      resolvePeerChatHeaderActions({
        isHost: true,
        isConnected: true,
        isBroadcastChannel: true,
        hasMobilePeer: false,
        selectedChannel: null,
        selectedPeerName: 'broadcast',
      }),
      {
        showRing: true,
        ring: {
          disabled: true,
          isTargeted: false,
          args: null,
        },
        showPingHost: false,
        pingHostDisabled: false,
      }
    );
  });

  it('dispatches PeerChat Ping Host exclusively through onPingMac instead of ring_device', () => {
    const dispatched: string[] = [];
    const onPingMac = () => dispatched.push('ping_mac');
    const onRingDevice = (target: string) => dispatched.push(`ring_device:${target}`);

    const actions = resolvePeerChatHeaderActions({
      isHost: false,
      isConnected: true,
      isBroadcastChannel: true,
      hasMobilePeer: true,
      selectedChannel: null,
      selectedPeerName: 'broadcast',
    });

    assert.equal(actions.showPingHost, true);
    assert.equal(actions.pingHostDisabled, false);
    if (!actions.pingHostDisabled) {
      onPingMac();
    }
    if (actions.ring.args) {
      onRingDevice(actions.ring.args.target);
    }

    assert.deepEqual(dispatched, ['ping_mac', 'ring_device:mobile']);
  });
});
