import type { TabType } from './uiPreferences.ts';
import {
  createLazyComponent,
  createPrefetchHandlers,
  isSaveDataEnabled,
  type LazyModuleEntry,
  type LazyModuleOptions,
  type NavigatorConnectionLike,
  type PrefetchHandlers,
} from './lazyCore.ts';

export {
  createLazyComponent,
  createPrefetchHandlers,
  isSaveDataEnabled,
  type LazyModuleEntry,
  type LazyModuleOptions,
  type NavigatorConnectionLike,
  type PrefetchHandlers,
};

// ── Route-level chunks ──
export const LazyRoomDashboardApp = createLazyComponent(() =>
  import('../RoomDashboardApp.tsx').then((m) => ({ default: m.RoomDashboardApp }))
);

export const LazyShareDownloadPage = createLazyComponent(() =>
  import('../components/ShareDownloadPage.tsx').then((m) => ({ default: m.ShareDownloadPage }))
);

export const LazyJoinRoomPage = createLazyComponent(() =>
  import('../components/JoinRoomPage.tsx').then((m) => ({ default: m.JoinRoomPage }))
);

// ── Dashboard stage & tab chunks ──
export const LazyPwaInstallBanner = createLazyComponent(() =>
  import('../components/PwaInstallBanner.tsx').then((m) => ({ default: m.PwaInstallBanner }))
);

export const LazyFirstRunPairingStage = createLazyComponent(() =>
  import('../components/FirstRunPairingStage.tsx').then((m) => ({ default: m.FirstRunPairingStage }))
);

export const LazyUniversalClipboard = createLazyComponent(() =>
  import('../components/UniversalClipboard.tsx').then((m) => ({ default: m.UniversalClipboard }))
);

export const LazyPeerChat = createLazyComponent(() =>
  import('../components/PeerChat.tsx').then((m) => ({ default: m.PeerChat }))
);

export const LazyDeviceRemoteTools = createLazyComponent(() =>
  import('../components/DeviceRemoteTools.tsx').then((m) => ({ default: m.DeviceRemoteTools }))
);

export const LazyRemoteInputHostBanner = createLazyComponent(() =>
  import('../components/RemoteInputHostBanner.tsx')
);

// ── Dashboard modal chunks ──
export const LazyDevicePairingQR = createLazyComponent(() =>
  import('../components/DevicePairingQR.tsx').then((m) => ({ default: m.DevicePairingQR }))
);

export const LazyOfficeLockModal = createLazyComponent(() =>
  import('../components/OfficeLockModal.tsx').then((m) => ({ default: m.OfficeLockModal }))
);

export const LazyOfficeSecuritySettingsModal = createLazyComponent(() =>
  import('../components/OfficeSecuritySettingsModal.tsx').then((m) => ({
    default: m.OfficeSecuritySettingsModal,
  }))
);

export const LazyIncomingTransferModal = createLazyComponent(() =>
  import('../components/IncomingTransferModal.tsx').then((m) => ({
    default: m.IncomingTransferModal,
  }))
);

export const LazyCameraRapidSnap = createLazyComponent(() =>
  import('../components/CameraRapidSnap.tsx').then((m) => ({ default: m.CameraRapidSnap }))
);

export const LazyDirectDropManager = createLazyComponent(() =>
  import('../components/DirectDropManager.tsx').then((m) => ({ default: m.DirectDropManager }))
);

export const LazyNetworkTroubleshooterModal = createLazyComponent(() =>
  import('../components/NetworkTroubleshooterModal.tsx').then((m) => ({
    default: m.NetworkTroubleshooterModal,
  }))
);

export const LazyRingingModal = createLazyComponent(() =>
  import('../components/RingingModal.tsx').then((m) => ({ default: m.RingingModal }))
);

export const LazyCommandPaletteModal = createLazyComponent(() =>
  import('../components/CommandPaletteModal.tsx').then((m) => ({
    default: m.CommandPaletteModal,
  }))
);

export const LazyPeerRenamePopover = createLazyComponent(() =>
  import('../components/PeerRenamePopover.tsx').then((m) => ({
    default: m.PeerRenamePopover,
  }))
);

export const LazyDragDropPortal = createLazyComponent(() =>
  import('../components/DragDropPortal.tsx').then((m) => ({
    default: m.DragDropPortal,
  }))
);

// ── File transfer, dropzone & header chunks ──
export const LazyStagingQueueCard = createLazyComponent(() =>
  import('../components/StagingQueueCard.tsx').then((m) => ({ default: m.StagingQueueCard }))
);

export const LazyRoomDirectoryCard = createLazyComponent(() =>
  import('../components/RoomDirectoryCard.tsx').then((m) => ({ default: m.RoomDirectoryCard }))
);

export const LazyVaultDecryptModal = createLazyComponent(() =>
  import('../components/VaultDecryptModal.tsx').then((m) => ({ default: m.VaultDecryptModal }))
);

export const LazyHeaderCustomizeTab = createLazyComponent(() =>
  import('../components/HeaderCustomizeTab.tsx').then((m) => ({ default: m.HeaderCustomizeTab }))
);

export const LazyVaultFolderModal = createLazyComponent(() =>
  import('../components/VaultFolderModal.tsx').then((m) => ({ default: m.VaultFolderModal }))
);

export const LazyVaultMoveModal = createLazyComponent(() =>
  import('../components/VaultMoveModal.tsx').then((m) => ({ default: m.VaultMoveModal }))
);

export const LazyVaultExplorerChrome = createLazyComponent(() =>
  import('../components/VaultExplorerChrome.tsx').then((m) => ({
    default: m.VaultExplorerChrome,
  }))
);

export const LazyVaultInlineRenameForm = createLazyComponent(() =>
  import('../components/VaultInlineRenameForm.tsx').then((m) => ({
    default: m.VaultInlineRenameForm,
  }))
);

export const LazyConfirmModal = createLazyComponent(() =>
  import('../components/ConfirmModal.tsx').then((m) => ({
    default: m.ConfirmModal,
  }))
);

export const LazyHttpsSwitchModal = createLazyComponent(() =>
  import('../components/HttpsSwitchModal.tsx').then((m) => ({
    default: m.HttpsSwitchModal,
  }))
);

export const LazyVaultGridCard = createLazyComponent(() =>
  import('../components/VaultGridCard.tsx').then((m) => ({
    default: m.VaultGridCard,
  }))
);

export const LazyVaultBulkActionBar = createLazyComponent(() =>
  import('../components/VaultBulkActionBar.tsx').then((m) => ({
    default: m.VaultBulkActionBar,
  }))
);

export const LazyVaultOptionsPopover = createLazyComponent(() =>
  import('../components/VaultOptionsPopover.tsx').then((m) => ({ default: m.VaultOptionsPopover }))
);

export const LazyFilePreviewModal = createLazyComponent(() =>
  import('../components/FilePreviewModal.tsx').then((m) => ({ default: m.FilePreviewModal }))
);

export const LazyShareLinkModal = createLazyComponent(() =>
  import('../components/ShareLinkModal.tsx').then((m) => ({ default: m.ShareLinkModal }))
);

export const LazyActiveLinksDrawer = createLazyComponent(() =>
  import('../components/ActiveLinksDrawer.tsx').then((m) => ({ default: m.ActiveLinksDrawer }))
);

export const LazyHeaderQuickQr = createLazyComponent(() =>
  import('../components/HeaderQuickQr.tsx').then((m) => ({ default: m.HeaderQuickQr }))
);

export const LazyTransferTray = createLazyComponent(() =>
  import('../components/TransferTray.tsx').then((m) => ({ default: m.TransferTray }))
);

export const LazyStageTextModal = createLazyComponent(() =>
  import('../components/StageTextModal.tsx').then((m) => ({ default: m.StageTextModal }))
);

export const LazyTextSnippetModal = createLazyComponent(() =>
  import('../components/TextSnippetModal.tsx').then((m) => ({ default: m.TextSnippetModal }))
);

export const LazyClipboardQrModal = createLazyComponent(() =>
  import('../components/ClipboardQrModal.tsx').then((m) => ({ default: m.ClipboardQrModal }))
);

export function preloadTab(tab: TabType): Promise<void> {
  switch (tab) {
    case 'clipboard':
      return LazyUniversalClipboard.preload();
    case 'chat':
      return LazyPeerChat.preload();
    case 'tools':
      return LazyDeviceRemoteTools.preload();
    case 'files':
    default:
      return Promise.resolve();
  }
}
