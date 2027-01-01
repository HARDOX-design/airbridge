import { isEncryptedPayloadFilename } from './e2ee.ts';
import { isPreviewableFile } from './filePreview.ts';
import {
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerPreference,
} from './peerPreferences.ts';
import type { RoomDirectoryEntry } from './roomDirectory';
import {
  buildDuplicateDeviceTagMap,
  formatDisambiguatedDeviceName,
} from './verificationCode.ts';

export interface PaletteVaultFile {
  name: string;
  size: number;
  path: string;
  isDirectory?: boolean;
}

export interface PaletteMobilePeer {
  id: string;
  name: string;
  os: string;
  roomAlias?: string | null;
  isPinned?: boolean;
}

export interface ResolvedRingPickerPeer<T extends PaletteMobilePeer = PaletteMobilePeer> {
  device: T;
  displayName: string;
  rawName: string;
  collisionTag?: string;
}

export type CommandPaletteView =
  | { kind: 'root' }
  | { kind: 'vault-item'; file: PaletteVaultFile }
  | { kind: 'ring-picker' };

export type VaultItemActionKind =
  | 'decrypt'
  | 'download-raw'
  | 'browse-folder'
  | 'download-zip'
  | 'download'
  | 'preview';

export function shouldOpenVaultSubmenu(file: PaletteVaultFile): boolean {
  if (file.isDirectory) return true;
  if (isEncryptedPayloadFilename(file.name)) return true;
  return isPreviewableFile(file.name);
}

export function getVaultItemActionKinds(file: PaletteVaultFile): VaultItemActionKind[] {
  if (file.isDirectory) {
    return ['browse-folder', 'download-zip'];
  }
  if (isEncryptedPayloadFilename(file.name)) {
    return ['decrypt', 'download-raw'];
  }
  if (isPreviewableFile(file.name)) {
    return ['download', 'preview'];
  }
  return ['download'];
}

export function shouldPopPaletteView(
  view: CommandPaletteView,
  query: string
): boolean {
  return view.kind !== 'root' && query === '';
}

export function getVaultDownloadFilename(file: Pick<PaletteVaultFile, 'name' | 'isDirectory'>): string {
  return file.isDirectory ? `${file.name}.zip` : file.name;
}

export function shouldShowRingAllMobile(mobileDevices: readonly unknown[]): boolean {
  return mobileDevices.length > 0;
}

export function shouldShowPingHostAction(isHost: boolean): boolean {
  return !isHost;
}

export function buildRingPickerPeers<T extends PaletteMobilePeer>(
  mobileDevices: readonly T[],
  peerPreferences: Record<string, PeerPreference> = {},
  roomDirectory: readonly Pick<
    RoomDirectoryEntry,
    'deviceId' | 'roomAlias' | 'lastKnownName' | 'isPinned'
  >[] = []
): ResolvedRingPickerPeer<T>[] {
  const directoryById = new Map<
    string,
    Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName' | 'isPinned'>
  >();
  for (const entry of roomDirectory) {
    if (entry?.deviceId) {
      directoryById.set(entry.deviceId, entry);
    }
  }

  const enriched = mobileDevices.map((device) => {
    const dirEntry = directoryById.get(device.id);
    return {
      device,
      id: device.id,
      name: device.name,
      roomAlias: device.roomAlias ?? dirEntry?.roomAlias ?? null,
      lastKnownName: dirEntry?.lastKnownName ?? null,
      isPinned: Boolean(device.isPinned ?? dirEntry?.isPinned),
    };
  });

  const resolvedEntries = sortPeersWithFavorites(enriched, peerPreferences).map((entry) => {
    const resolved = resolvePeerLabel(entry, peerPreferences[entry.id]);
    return {
      device: entry.device,
      displayName: resolved.displayName,
      rawName: resolved.rawName,
    };
  });

  const duplicateTags = buildDuplicateDeviceTagMap(
    resolvedEntries,
    (entry) => entry.device.id,
    (entry) => entry.displayName
  );

  return resolvedEntries.map((entry) => {
    const collisionTag = duplicateTags.get(entry.device.id) ?? '';
    return {
      ...entry,
      displayName: formatDisambiguatedDeviceName(entry.displayName, collisionTag),
      collisionTag,
    };
  });
}
