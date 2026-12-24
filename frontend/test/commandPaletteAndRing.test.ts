import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatRingToastMessage,
  getConnectedMobilePeers,
  resolveRingDeviceOs,
  shouldRingCurrentDevice,
} from '../src/utils/ringDevice.ts';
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
});
