import React, { useState, useEffect, useRef, useCallback, useMemo, Suspense } from 'react';
import { LazyMotion, m, AnimatePresence, MotionConfig } from 'framer-motion';
import { Users, UserCheck, UserX, RefreshCw, Copy, Check, Activity, WifiOff, Link2, Power, ExternalLink, FileText, ShieldCheck } from 'lucide-react';
import { Header } from './components/Header';
import { isCapabilitySupported } from './utils/serverCapabilities';
import { SlidingIndicator } from './components/SlidingIndicator';
import {
  ACCENT_PRESETS,
  FONT_SCALE_VALUES,
  type ChatBubbleStyle,
  type ChatDensity,
  type CornerRadius,
  type FileViewMode,
  type FontFamilyPreset,
  type FontScalePreset,
  type LayoutWidth,
  type SurfaceStyle,
  type UiPreferences,
} from './utils/uiPreferences';
import { SkipLink } from './components/SkipLink';
import { AirDropRadar } from './components/AirDropRadar';
import { FileTransfer, type TransferTimingRecord } from './components/FileTransfer';
import { normalizeVaultDir, prefixUploadRelativePath } from './utils/vaultExplorer';
import {
  M3AirDropIcon,
  M3ClipboardIcon,
  M3ChatIcon,
  M3ToolsIcon,
} from './components/M3Icons';
import { getHostLabel } from './utils/deviceOs';
import {
  copyToClipboard,
  copyImageToClipboard,
  extractFilesFromClipboardData,
  extractImageFilesFromClipboardData,
  isEditableElement,
  readTextFromClipboard,
  resolveClipboardSenderName,
} from './utils/clipboard';
import { SoundEffects } from './components/SoundEffects';
import { useFocusTransition } from './hooks/useFocusTransition';
import { useHostClipboardPolicy } from './hooks/useHostClipboardPolicy';
import type { HostSettingsTabId } from './components/OfficeSecuritySettingsModal';
import type { HostClipboardSyncState, HostClipboardSyncUpdateResult } from './utils/hostClipboardSync';
import { focusFallbackElement } from './utils/focusManagement';

import { InlineLoadingShell, ModalLoadingShell, TabLoadingShell } from './components/LoadingShells';
import {
  LazyCameraRapidSnap,
  LazyCommandPaletteModal,
  LazyDevicePairingQR,
  LazyDeviceRemoteTools,
  LazyDirectDropManager,
  LazyDragDropPortal,
  LazyFirstRunPairingStage,
  LazyIncomingTransferModal,
  LazyNetworkTroubleshooterModal,
  LazyOfficeLockModal,
  LazyOfficeSecuritySettingsModal,
  LazyPeerChat,
  LazyPwaInstallBanner,
  LazyRemoteInputHostBanner,
  LazyRingingModal,
  LazyStageTextModal,
  LazyTransferTray,
  LazyUniversalClipboard,
  createPrefetchHandlers,
  preloadTab,
} from './utils/lazyRegistry';

const loadMotionFeatures = () => import('./motionFeatures').then((mod) => mod.default);

const unwrapLazy = <T,>(entry: { Component: T }): T => entry.Component;
const FirstRunPairingStage = unwrapLazy(LazyFirstRunPairingStage);
const OfficeLockModal = unwrapLazy(LazyOfficeLockModal);
const DevicePairingQR = unwrapLazy(LazyDevicePairingQR);
const UniversalClipboard = unwrapLazy(LazyUniversalClipboard);
const DeviceRemoteTools = unwrapLazy(LazyDeviceRemoteTools);
const DirectDropManager = unwrapLazy(LazyDirectDropManager);
const PeerChat = unwrapLazy(LazyPeerChat);
const PwaInstallBanner = unwrapLazy(LazyPwaInstallBanner);
const RemoteInputHostBanner = unwrapLazy(LazyRemoteInputHostBanner);
const CameraRapidSnap = unwrapLazy(LazyCameraRapidSnap);
const RingingModal = unwrapLazy(LazyRingingModal);
const NetworkTroubleshooterModal = unwrapLazy(LazyNetworkTroubleshooterModal);
const OfficeSecuritySettingsModal = unwrapLazy(LazyOfficeSecuritySettingsModal);
const IncomingTransferModal = unwrapLazy(LazyIncomingTransferModal);
const CommandPaletteModal = unwrapLazy(LazyCommandPaletteModal);
const StageTextModal = unwrapLazy(LazyStageTextModal);
const TransferTray = unwrapLazy(LazyTransferTray);
const DragDropPortal = unwrapLazy(LazyDragDropPortal);
import { useWebSocket, deduplicateDevices, type ChatAttachment } from './hooks/useWebSocket';
import type { ChatAttachmentUploadOptions } from './utils/chatAttachments';
import { serverUrl } from './utils/serverUrl';
import { getAuthHeaders } from './utils/device';
import { getPairingApprovalCode } from './utils/verificationCode';
import { usePeerPreferences } from './hooks/usePeerPreferences';
import { getOfflineFavorites, resolvePeerLabel } from './utils/peerPreferences';
import { ROOM_BROADCAST_CHANNEL, getMessageChannelId, getOfflineDmActivityIds } from './utils/chatChannels';
import { useVaultFiles, type VaultFileItem } from './hooks/useVaultFiles';
import { getConnectedMobilePeers } from './utils/ringDevice';
import { getVaultDownloadFilename } from './utils/commandPalette';
import {
  collectPendingShareRequests,
  formatShareRequestActionText,
  formatShareRequestAnnouncement,
} from './hooks/useShareLinks';
import { ShareLinksProvider } from './contexts/ShareLinksContext';
import { useShareLinksContext } from './hooks/useShareLinksContext';
import { useAutoSaveDrops } from './hooks/useAutoSaveDrops';
import { useStagingQueue } from './hooks/useStagingQueue';
import { evaluateStagingCapacity, formatRecipientSummary, summarizeStagedItems } from './utils/stagingQueue';
import {
  formatUploadValidationError,
  validatePreUpload,
} from './utils/uploadValidation';
import { useTheme } from './hooks/useTheme';
import { useAnnouncer } from './hooks/useAnnouncer';
import { useStatusAnnouncement } from './hooks/useStatusAnnouncement';
import { useTranslation, normalizeLanguagePreference, translatePreflightError, getFallbackLang } from './i18n/index.ts';
import { isIosDevice, isMobileDevice } from './utils/downloadCapabilities';
import {
  getPwaInstallHintKey,
  isIosSafariBrowser,
  isStandaloneDisplayMode,
  persistPwaInstallDismissed,
  readPwaInstallDismissed,
  resolvePwaInstallBannerMode,
  triggerPwaInstallPrompt,
  type BeforeInstallPromptEvent,
} from './utils/pwaInstall';

const TAB_PANEL_MOTION = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  transition: { duration: 0.14, ease: 'easeOut' as const },
};
import {
  scanDataTransferItems,
  extractFilesFromList,
  partitionHiddenFiles,
  type TraversedFile,
} from './utils/folderUpload';
import type { DirectBatchComposerItem, DirectBatchComposerRequest } from './utils/directBatch';
import { createDirectDropEventGate, DIRECT_DROP_EVENT_NAME } from './utils/directDropGate';
import { TransferManagerProvider } from './contexts/TransferManagerContext';
import { useTransferManager } from './hooks/useTransferManager';
import type { TransferEncryptedSource } from './utils/transferManager';
import { buildHttpsSwitchUrl } from './utils/e2ee';
import type {
  LaunchQueueLike,
  ShareQueryState,
} from './utils/shareTarget';

let shareTargetModulePromise: Promise<typeof import('./utils/shareTarget')> | null = null;
const loadShareTarget = () => {
  shareTargetModulePromise ??= import('./utils/shareTarget');
  return shareTargetModulePromise;
};

type ConnectionStatusBannerIconTone = 'danger' | 'warning';

const CONNECTION_STATUS_BANNER_ICON_STYLES: Record<ConnectionStatusBannerIconTone, React.CSSProperties> = {
  danger: { background: 'rgba(225, 29, 72, 0.1)', color: 'var(--status-danger-text)' },
  warning: { background: 'rgba(245, 158, 11, 0.12)', color: 'var(--status-warning-text)' },
};

interface ConnectionStatusBannerProps {
  role: 'alert' | 'region' | 'status';
  ariaLabel: string;
  borderClassName: string;
  paddingClassName?: string;
  iconTone: ConnectionStatusBannerIconTone;
  icon: React.ReactNode;
  title: string;
  description: React.ReactNode;
  code?: number;
  extraDescription?: React.ReactNode;
  actions?: React.ReactNode;
  primaryActionLabel?: string;
  diagnosticsLabel?: string;
  onPrimaryAction?: () => void;
  onOpenDiagnostics?: () => void;
}

const ConnectionStatusBanner: React.FC<ConnectionStatusBannerProps> = ({
  role,
  ariaLabel,
  borderClassName,
  paddingClassName = 'p-5',
  iconTone,
  icon,
  title,
  description,
  code,
  extraDescription,
  actions,
  primaryActionLabel,
  diagnosticsLabel,
  onPrimaryAction,
  onOpenDiagnostics,
}) => {
  const { t } = useTranslation();
  return (
  <div
    role={role}
    aria-label={ariaLabel}
    className={`ab-card ${paddingClassName} flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 ${borderClassName}`}
  >
    <div className="flex items-center gap-3 min-w-0">
      <div
        className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
        style={CONNECTION_STATUS_BANNER_ICON_STYLES[iconTone]}
      >
        {icon}
      </div>
      <div className="min-w-0">
        <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
          {title}
        </h2>
        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          {description}
          {code != null && (
            <>
              {' '}
              <span className="font-mono" style={{ color: 'var(--text-tertiary)' }}>
                {t('app.closeCode', { code })}
              </span>
            </>
          )}
        </p>
        {extraDescription}
      </div>
    </div>
    <div className={`flex items-center gap-2 shrink-0 self-stretch sm:self-auto${actions ? ' flex-wrap' : ''}`}>
      {actions ?? (
        <>
          <button
            type="button"
            onClick={onPrimaryAction}
            className="ab-btn ab-btn-primary text-xs h-9 px-4 flex-1 sm:flex-none"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{primaryActionLabel}</span>
          </button>
          <button
            type="button"
            onClick={onOpenDiagnostics}
            className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none"
          >
            <Activity className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{diagnosticsLabel}</span>
          </button>
        </>
      )}
    </div>
  </div>
  );
};

const RoomDashboardContent: React.FC = () => {
  const { theme, themeMode, toggleTheme, setThemeMode } = useTheme();
  const { t, locale, languagePreference, setLanguagePreference } = useTranslation();
  const { announce, announceAssertive, createProgressTracker } = useAnnouncer();

  const [uiPrefs, setUiPrefs] = useState<UiPreferences>(() => {
    try {
      const saved = localStorage.getItem('airbridge_ui_prefs');
      if (saved) {
        const parsed = JSON.parse(saved);
        const fontScale: FontScalePreset =
          parsed.fontScale === 'small' || parsed.fontScale === 'large' ? parsed.fontScale : 'default';
        const chatDensity: ChatDensity =
          parsed.chatDensity === 'compact' ? 'compact' : 'comfortable';
        const surfaceStyle: SurfaceStyle =
          parsed.surfaceStyle === 'soft' || parsed.surfaceStyle === 'crisp' ? parsed.surfaceStyle : 'default';
        const cornerRadius: CornerRadius =
          parsed.cornerRadius === 'sharp' || parsed.cornerRadius === 'rounded' ? parsed.cornerRadius : 'default';
        const fontFamily: FontFamilyPreset =
          parsed.fontFamily === 'system' || parsed.fontFamily === 'mono' ? parsed.fontFamily : 'sans';
        const layoutWidth: LayoutWidth = parsed.layoutWidth === 'wide' ? 'wide' : 'normal';
        const defaultFileView: FileViewMode = parsed.defaultFileView === 'grid' ? 'grid' : 'table';
        const chatBubbleStyle: ChatBubbleStyle =
          parsed.chatBubbleStyle === 'outlined' ? 'outlined' : 'soft';
        return {
          accentColor: parsed.accentColor && ACCENT_PRESETS[parsed.accentColor as keyof typeof ACCENT_PRESETS] ? parsed.accentColor : 'blue',
          confettiEnabled: parsed.confettiEnabled !== false,
          soundEnabled: parsed.soundEnabled !== false,
          compactStage: Boolean(parsed.compactStage),
          language: normalizeLanguagePreference(parsed.language),
          desktopNotificationsEnabled: Boolean(parsed.desktopNotificationsEnabled),
          autoClearCompletedTransfers: Boolean(parsed.autoClearCompletedTransfers),
          surfaceStyle,
          cornerRadius,
          fontFamily,
          layoutWidth,
          defaultFileView,
          chatBubbleStyle,
          showSenderAvatars: parsed.showSenderAvatars !== false,
          showKeyboardHints: parsed.showKeyboardHints !== false,
          compactHeader: Boolean(parsed.compactHeader),
          fontScale,
          chatDensity,
          showChatTimestamps: parsed.showChatTimestamps !== false,
          reducedMotion: Boolean(parsed.reducedMotion),
          sendWithCtrlEnter: Boolean(parsed.sendWithCtrlEnter),
        };
      }
    } catch {}
    return {
      accentColor: 'blue',
      confettiEnabled: true,
      soundEnabled: true,
      compactStage: false,
      language: 'auto',
      desktopNotificationsEnabled: false,
      autoClearCompletedTransfers: false,
      surfaceStyle: 'default',
      cornerRadius: 'default',
      fontFamily: 'sans',
      layoutWidth: 'normal',
      defaultFileView: 'table',
      chatBubbleStyle: 'soft',
      showSenderAvatars: true,
      showKeyboardHints: true,
      compactHeader: false,
      fontScale: 'default',
      chatDensity: 'comfortable',
      showChatTimestamps: true,
      reducedMotion: false,
      sendWithCtrlEnter: false,
    };
  });

  const updateUiPrefs = (patch: Partial<UiPreferences>) => {
    if (patch.language !== undefined) {
      setLanguagePreference(patch.language);
    }
    if (patch.themeMode !== undefined) {
      setThemeMode(patch.themeMode);
    }
    setUiPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem('airbridge_ui_prefs', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  type TabType = 'files' | 'clipboard' | 'chat' | 'tools';

  const getInitialTab = (): TabType => {
    try {
      const hash = window.location.hash.replace('#', '').toLowerCase();
      if (hash === 'tools' || hash === 'clipboard' || hash === 'chat' || hash === 'files') {
        return hash as TabType;
      }
      if (hash === 'airdrop') return 'files';

      const saved = localStorage.getItem('airbridge_active_tab') as TabType;
      if (saved === 'tools' || saved === 'clipboard' || saved === 'chat' || saved === 'files') {
        return saved;
      }
    } catch { }
    return 'files';
  };

  const [activeTab, setActiveTab] = useState<TabType>(getInitialTab);
  const isChatActive = activeTab === 'chat';
  const [hasVisitedChat, setHasVisitedChat] = useState(isChatActive);
  const activeTabRef = useRef<TabType>(activeTab);
  const [activeChatChannelId, setActiveChatChannelId] = useState<string>(ROOM_BROADCAST_CHANNEL);
  const activeChatChannelIdRef = useRef<string>(ROOM_BROADCAST_CHANNEL);
  const [unreadByChannel, setUnreadByChannel] = useState<Record<string, number>>({});
  const myDeviceIdRef = useRef<string>('');
  const clearFavoritePeerRef = useRef<((deviceId: string) => Promise<void>) | null>(null);

  const {
    isConnected,
    connectionState,
    lastCloseEvent,
    kickedInfo,
    serverRestartInfo,
    markServerStopped,
    reconnectAttempt,
    devices,
    roomDirectory,
    pendingRoomDirectoryRemovals,
    myDeviceId,
    deviceName,
    updateDeviceName,
    serverInfo,
    refreshInfo,
    roomSettings,
    roomFullInfo,
    updateRoomSettings,
    updateVaultDestination,
    pickVaultFolder,
    kickDevice,
    updateRoomDirectoryEntry,
    removeRoomDirectoryEntry,
    retryConnection,
    isAndroid,
    isMac,
    isWindows,
    officePin,
    isOfficeLocked,
    isAuthenticated,
    officeSecurityEnabled,
    verifyAndSetOfficePin,
    redeemOfficePairingCode,
    configureOfficeSecurity,
    handleApproveDevice,
    clipboardItems,
    chatMessages,
    outboxMessages,
    hydratedPeerPreferences,
    isRinging,
    ringSource,
    recentUploadedFiles,
    pendingTransferReviews,
    previewTransferReview,
    respondToTransferReview,
    activeToast,
    undoToasts,
    isUndoPaused,
    isUndoPinned,
    isUndoExpiringSoon,
    pauseStandardToastTimer,
    resumeStandardToastTimer,
    pauseUndoTimers,
    resumeUndoTimers,
    setUndoPinned,
    sendClipboard,
    sendClipboardImage,
    toggleClipboardPin,
    deleteClipboardItem,
    deleteClipboardItems,
    clearClipboard,
    ringDevice,
    sendUrlToDevice,
    sendDirectSignal,
    dismissRing,
    pingMac,
    pingHost,
    mediaState,
    mediaControls,
    remoteInputActivity,
    sendRemoteInput,
    sendChatMessage,
    queueChatMessage,
    updateOutboxMessage,
    cancelOutboxMessage,
    retryOutboxMessage,
    clearChat,
    showToast,
  } = useWebSocket({
    onToast: (toast) => {
      const politeness = toast.type === 'error' || toast.type === 'warning' ? 'assertive' : 'polite';
      announce(toast.message, politeness, toast.lang);
    },
    onChatMessage: (message) => {
      if (message.fromId === myDeviceIdRef.current) return;
      const channelId = getMessageChannelId(message, myDeviceIdRef.current);
      if (activeTabRef.current === 'chat' && activeChatChannelIdRef.current === channelId) {
        return;
      }
      setUnreadByChannel((prev) => ({
        ...prev,
        [channelId]: (prev[channelId] || 0) + 1,
      }));
    },
    onRoomDirectoryEntryRemoved: (deviceId) => {
      void clearFavoritePeerRef.current?.(deviceId);
    },
    desktopNotificationsEnabled: uiPrefs.desktopNotificationsEnabled,
  });

  useEffect(() => {
    myDeviceIdRef.current = myDeviceId;
  }, [myDeviceId]);

  useEffect(() => {
    activeChatChannelIdRef.current = activeChatChannelId;
  }, [activeChatChannelId]);

  const [pairingStageDismissed, setPairingStageDismissed] = useState(false);
  const [isQrOpen, setIsQrOpen] = useState(false);
  const [isCameraSnapOpen, setIsCameraSnapOpen] = useState(false);
  const [directDropActivated, setDirectDropActivated] = useState(false);
  const [directDropGate] = useState(() => createDirectDropEventGate());
  const [pendingDirectSend, setPendingDirectSend] = useState<{
    peerId: string;
    peerName: string;
    files: File[];
    nonce: number;
  } | null>(null);
  const [directComposerRequest, setDirectComposerRequest] = useState<DirectBatchComposerRequest | null>(null);
  const handleDirectDropPick = useCallback((peerId: string, peerName: string) => {
    setDirectDropActivated(true);
    setDirectComposerRequest({ peerId, peerName, items: [], nonce: Date.now() });
  }, []);
  const handlePeerDropFiles = useCallback(
    (peerId: string, peerName: string, items: TraversedFile[]) => {
      setDirectDropActivated(true);
      setDirectComposerRequest({
        peerId,
        peerName,
        items,
        nonce: Date.now(),
      });
    },
    []
  );
  const handleClearPendingDirectSend = useCallback(() => {
    setPendingDirectSend(null);
  }, []);
  const handleClearDirectComposer = useCallback(() => {
    setDirectComposerRequest(null);
  }, []);
  const consumeQueuedDirectEvents = useCallback(
    () => directDropGate.drainAndMarkReady(),
    [directDropGate]
  );

  useEffect(() => {
    if (directDropGate.isReady()) return;
    const onEarlyDirectEvent = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, unknown>>).detail;
      if (detail && typeof detail === 'object' && directDropGate.enqueue(detail)) {
        setDirectDropActivated(true);
      }
    };
    window.addEventListener(DIRECT_DROP_EVENT_NAME, onEarlyDirectEvent);
    return () => window.removeEventListener(DIRECT_DROP_EVENT_NAME, onEarlyDirectEvent);
  }, [directDropGate]);

  const shouldMountDirectDrop =
    directDropActivated || pendingDirectSend !== null || directComposerRequest !== null;
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState(false);
  const [isOfficeSecurityOpen, setIsOfficeSecurityOpen] = useState(false);
  const [officeSecurityInitialTab, setOfficeSecurityInitialTab] = useState<HostSettingsTabId | undefined>(undefined);
  const openOfficeSecuritySettings = useCallback((initialTab?: HostSettingsTabId) => {
    setOfficeSecurityInitialTab(initialTab);
    setIsOfficeSecurityOpen(true);
  }, []);
  const [isCommandOpen, setIsCommandOpen] = useState(false);
  const [isApprovingReq, setIsApprovingReq] = useState(false);
  const [shareQueueNowMs, setShareQueueNowMs] = useState(() => Date.now());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isPwaStandalone, setIsPwaStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [isPwaBannerDismissed, setIsPwaBannerDismissed] = useState<boolean>(() => readPwaInstallDismissed());

  const {
    links: shareLinks,
    decidingShareRequestId,
    openShareModalLinkId,
    decideShareRequest,
    setEnabled: setShareLinksEnabled,
    setShowToast: setShareLinksShowToast,
  } = useShareLinksContext();

  useEffect(() => {
    setShareLinksEnabled(!isOfficeLocked);
  }, [isOfficeLocked, setShareLinksEnabled]);

  useEffect(() => {
    setShareLinksShowToast(showToast);
  }, [showToast, setShareLinksShowToast]);

  const hasAnyPendingShareRequests = useMemo(
    () =>
      shareLinks.some(
        (link) => !link.revoked && Array.isArray(link.pendingRequests) && link.pendingRequests.length > 0
      ),
    [shareLinks]
  );

  useEffect(() => {
    if (!hasAnyPendingShareRequests) return;
    const tick = setInterval(() => {
      setShareQueueNowMs(Date.now());
    }, 5000);
    return () => clearInterval(tick);
  }, [hasAnyPendingShareRequests]);

  const visiblePendingShareRequests = useMemo(
    () => collectPendingShareRequests(shareLinks, shareQueueNowMs, openShareModalLinkId),
    [shareLinks, shareQueueNowMs, openShareModalLinkId]
  );

  const effectiveUiPrefs: UiPreferences =
    uiPrefs.language === languagePreference && uiPrefs.themeMode === themeMode
      ? uiPrefs
      : { ...uiPrefs, language: languagePreference, themeMode };

  useEffect(() => {
    const preset = ACCENT_PRESETS[uiPrefs.accentColor] || ACCENT_PRESETS.blue;
    const root = document.documentElement.style;
    const isDarkMode = theme === 'dark';
    const accent = isDarkMode ? preset.darkHex : preset.hex;
    const accentHover = isDarkMode ? preset.darkHoverHex : preset.hoverHex;
    const accentOn = isDarkMode ? '#0B0B0E' : '#FFFFFF';
    root.setProperty('--accent', accent);
    root.setProperty('--accent-hover', accentHover);
    root.setProperty('--accent-on', accentOn);
    root.setProperty('--accent-soft', preset.soft);
    root.setProperty('--focus-ring', accent);
    root.setProperty('--btn-accent-bg', accent);
    root.setProperty('--btn-accent-hover', accentHover);
  }, [uiPrefs.accentColor, theme]);

  useEffect(() => {
    const scaleKey = uiPrefs.fontScale || 'default';
    const scaleValue = FONT_SCALE_VALUES[scaleKey] ?? '';
    document.documentElement.style.fontSize = scaleValue;
    return () => {
      document.documentElement.style.fontSize = '';
    };
  }, [uiPrefs.fontScale]);

  useEffect(() => {
    if (uiPrefs.reducedMotion) {
      document.documentElement.setAttribute('data-reduced-motion', 'true');
    } else {
      document.documentElement.removeAttribute('data-reduced-motion');
    }
    return () => {
      document.documentElement.removeAttribute('data-reduced-motion');
    };
  }, [uiPrefs.reducedMotion]);

  useEffect(() => {
    const html = document.documentElement;
    const setOrClear = (attr: string, val: string | undefined, defaultVal: string) => {
      if (val && val !== defaultVal) {
        html.setAttribute(attr, val);
      } else {
        html.removeAttribute(attr);
      }
    };
    setOrClear('data-surface-style', uiPrefs.surfaceStyle, 'default');
    setOrClear('data-radius', uiPrefs.cornerRadius, 'default');
    setOrClear('data-font-family', uiPrefs.fontFamily, 'sans');
    setOrClear('data-layout-width', uiPrefs.layoutWidth, 'normal');
    return () => {
      html.removeAttribute('data-surface-style');
      html.removeAttribute('data-radius');
      html.removeAttribute('data-font-family');
      html.removeAttribute('data-layout-width');
    };
  }, [uiPrefs.surfaceStyle, uiPrefs.cornerRadius, uiPrefs.fontFamily, uiPrefs.layoutWidth]);

  useEffect(() => {
    SoundEffects.setMuted(!uiPrefs.soundEnabled);
  }, [uiPrefs.soundEnabled]);

  // Global Drag & Drop + Targeted Peer State
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);
  const [isChatDraggingFiles, setIsChatDraggingFiles] = useState(false);
  const [lastUploadSummary, setLastUploadSummary] = useState<{
    label: string;
    totalBytes: number;
    durationMs: number;
    avgSpeedMBs: number;
    fileCount: number;
  } | null>(null);
  const [transferTimings, setTransferTimings] = useState<Record<string, TransferTimingRecord>>({});
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [decryptTarget, setDecryptTarget] = useState<TransferEncryptedSource | null>(null);
  const [previewFile, setPreviewFile] = useState<VaultFileItem | null>(null);
  const [pendingFolderToOpen, setPendingFolderToOpen] = useState<VaultFileItem | null>(null);
  const handlePendingFolderConsumed = useCallback(() => {
    setPendingFolderToOpen(null);
  }, []);

  const {
    jobs: transferJobs,
    enqueueUpload,
    enqueueDownload,
    enqueueBatchZipDownload,
    setCallbacks: setTransferCallbacks,
  } = useTransferManager();

  useEffect(() => {
    setTransferCallbacks({
      onToast: showToast,
      createProgressTracker,
      onRecordTiming: (key, timing) => {
        setTransferTimings((prev) => ({ ...prev, [key]: timing }));
      },
      onUploadComplete: ({ job, result, items }) => {
        if (result.status !== 'completed') return;
        if (uiPrefs.soundEnabled && 'vibrate' in navigator) navigator.vibrate?.([12, 30, 18]);
        if (uiPrefs.confettiEnabled) {
          void import('canvas-confetti')
            .then(({ default: confetti }) => {
              confetti({
                particleCount: 40,
                spread: 50,
                origin: { y: 0.25 },
                colors: ['#3B82F6', '#10B981', '#60A5FA'],
              });
            })
            .catch(() => {});
        }
        setLastUploadSummary({
          label: job.label,
          totalBytes: result.totalBytes,
          durationMs: result.durationMs,
          avgSpeedMBs: result.avgSpeedMBs,
          fileCount: result.uploadedCount || items.length,
        });
      },
    });
  }, [setTransferCallbacks, showToast, createProgressTracker, uiPrefs.soundEnabled, uiPrefs.confettiEnabled]);

  const {
    autoReceiveDrops,
    toggleAutoReceiveDrops,
    mobileTurboParallel,
    toggleMobileTurboParallel,
  } = useAutoSaveDrops({
    myDeviceId,
    showToast,
    enqueueDownload,
    enqueueBatchZipDownload,
  });

  const {
    stagedItems,
    stageFiles,
    stageTextSnippet,
    updateStagedTextSnippet,
    removeStagedItem,
    removeStagedItems,
    clearStagedItems,
  } = useStagingQueue();
  const [isSendingStaged, setIsSendingStaged] = useState(false);
  const [stageTextModal, setStageTextModal] = useState<{
    isOpen: boolean;
    initialText: string;
    editingItemId: string | null;
    editingItemName: string | null;
    fallbackHint: string | null;
  }>({
    isOpen: false,
    initialText: '',
    editingItemId: null,
    editingItemName: null,
    fallbackHint: null,
  });

  const handleOpenStageTextModal = useCallback((initialText = '', fallbackHint: string | null = null) => {
    setStageTextModal({
      isOpen: true,
      initialText,
      editingItemId: null,
      editingItemName: null,
      fallbackHint,
    });
  }, []);

  const handleEditStagedTextItem = useCallback((item: { id: string; name: string; textSnippet?: string }) => {
    setStageTextModal({
      isOpen: true,
      initialText: item.textSnippet ?? '',
      editingItemId: item.id,
      editingItemName: item.name,
      fallbackHint: null,
    });
  }, []);

  const handleSubmitStageTextModal = useCallback((text: string) => {
    const { editingItemId } = stageTextModal;
    if (editingItemId) {
      const updated = updateStagedTextSnippet(editingItemId, text);
      if (updated) {
        showToast(t('stagingQueue.updatedTextToast'), 'success');
      }
    } else {
      const created = stageTextSnippet(text);
      if (created) {
        showToast(t('stagingQueue.stagedTextToast'), 'success');
      }
    }
    setStageTextModal((prev) => ({ ...prev, isOpen: false, fallbackHint: null }));
  }, [stageTextModal, stageTextSnippet, updateStagedTextSnippet, showToast, t]);

  const handlePickClipboardForStaging = useCallback(async () => {
    const result = await readTextFromClipboard();
    if (result.ok) {
      const staged = stageTextSnippet(result.text);
      if (staged) {
        showToast(t('stagingQueue.stagedTextToast'), 'success');
      }
      return;
    }
    if (result.reason === 'empty') {
      showToast(t('clipboard.clipboardEmpty'), 'info');
      return;
    }
    handleOpenStageTextModal('', t('stagingQueue.clipboardFallbackHint'));
  }, [stageTextSnippet, showToast, t, handleOpenStageTextModal]);

  const [peerAutoClipSync, setPeerAutoClipSync] = useState<boolean>(() => {
    try {
      return localStorage.getItem('airbridge_auto_clip') !== 'false';
    } catch {
      return true;
    }
  });
  const {
    policy: hostClipboardPolicy,
    isUpdating: isUpdatingHostClipboardPolicy,
    updatePolicy: updateHostClipboardPolicy,
  } = useHostClipboardPolicy({
    isHost: Boolean(serverInfo?.isHost),
    initialPolicy: serverInfo?.hostClipboardSync,
    isConnected,
    isSettingsModalOpen: isOfficeSecurityOpen,
    getHeaders: getAuthHeaders,
  });
  const autoClipSync = serverInfo?.isHost
    ? !hostClipboardPolicy.paused
    : peerAutoClipSync;
  const [quickPasteDraft, setQuickPasteDraft] = useState('');
  const [sharedClipboardDraft, setSharedClipboardDraft] = useState('');
  const [sharedChatDraft, setSharedChatDraft] = useState('');
  const [encryptEnabled, setEncryptEnabled] = useState(false);
  const [instantSend, setInstantSend] = useState<boolean>(() => {
    try {
      return localStorage.getItem('airbridge_instant_send') !== 'false';
    } catch {
      return true;
    }
  });
  const toggleInstantSend = useCallback(() => {
    setInstantSend((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('airbridge_instant_send', next ? 'true' : 'false');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const [encryptPassphrase, setEncryptPassphrase] = useState('');
  const [initialShareTarget, setInitialShareTarget] = useState<'files' | 'text' | null>(null);
  const pendingDeepLinkShareRef = useRef<ShareQueryState[]>([]);
  const hasHandledInitialShareRef = useRef(false);
  const isConsumingShareRef = useRef(false);
  const pendingShareRecheckRef = useRef(false);
  const lastShareNoticeRef = useRef<{ key: string; at: number } | null>(null);
  const consumePendingSharesRef = useRef<() => void>(() => {});
  const handleRuntimeShareLaunchRef = useRef<(shareState: ShareQueryState) => void>(() => {});
  const stageIncomingFilesRef = useRef<((items: TraversedFile[] | FileList | File[], isFromInput?: boolean, explicitTargetIds?: string[]) => void) | null>(null);
  const [copiedLatestClip, setCopiedLatestClip] = useState(false);
  const lastSyncedClipRef = useRef<string>(clipboardItems[0]?.text || '');

  const handleUpdateHostClipboardPolicy = useCallback(
    async (
      patch: Partial<HostClipboardSyncState>,
    ): Promise<HostClipboardSyncUpdateResult> => {
      const result = await updateHostClipboardPolicy(patch);
      if (!result.ok) {
        showToast(result.error || t('app.hostClipSyncUpdateFailed'), 'error', {
          lang: getFallbackLang(locale, true),
        });
        return result;
      }
      if (typeof patch.paused === 'boolean') {
        showToast(
          !result.policy.paused ? t('app.autoClipSyncOn') : t('app.autoClipSyncPaused'),
          'info',
        );
      } else if (typeof patch.excludePasswords === 'boolean') {
        showToast(
          result.policy.excludePasswords
            ? t('app.hostClipExcludePasswordsOn')
            : t('app.hostClipExcludePasswordsOff'),
          'info',
        );
      }
      return result;
    },
    [updateHostClipboardPolicy, showToast, t, locale],
  );

  const toggleAutoClipSync = () => {
    if (serverInfo?.isHost) {
      if (isUpdatingHostClipboardPolicy) return;
      void handleUpdateHostClipboardPolicy({ paused: !hostClipboardPolicy.paused });
      return;
    }

    setPeerAutoClipSync((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('airbridge_auto_clip', next ? 'true' : 'false');
      } catch {}
      showToast(next ? t('app.autoClipSyncOn') : t('app.autoClipSyncPaused'), 'info');
      return next;
    });
  };

  useEffect(() => {
    const latest = clipboardItems[0]?.text;
    if (latest) lastSyncedClipRef.current = latest;
  }, [clipboardItems]);

  useEffect(() => {
    if (!autoClipSync || !isConnected || isOfficeLocked) return;
    if (!serverInfo?.isHost && roomSettings.allowClipboard === false) return;

    const tryAutoPushClipboard = async () => {
      if (document.visibilityState !== 'visible') return;
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') return;
      try {
        const text = await navigator.clipboard.readText();
        if (text && text.trim() && text !== lastSyncedClipRef.current) {
          if (sendClipboard(text)) lastSyncedClipRef.current = text;
        }
      } catch {}
    };

    const onFocusOrVisible = () => {
      tryAutoPushClipboard();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [autoClipSync, isConnected, isOfficeLocked, serverInfo?.isHost, roomSettings.allowClipboard, sendClipboard, showToast]);

  useEffect(() => {
    const handleCmdK = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleCmdK);
    return () => window.removeEventListener('keydown', handleCmdK);
  }, []);

  const offlineDmDeviceIds = useMemo(
    () =>
      getOfflineDmActivityIds({
        chatMessages,
        unreadByChannel,
        outboxMessages,
        myDeviceId,
      }),
    [chatMessages, unreadByChannel, outboxMessages, myDeviceId]
  );

  const handleCopyLatestClip = useCallback(async (copiedTextMsg: string) => {
    const latest = clipboardItems[0];
    if (!latest) return;
    if (latest.kind === 'image' && latest.imageUrl) {
      const res = await copyImageToClipboard(latest.imageUrl, latest.imageId, Boolean(serverInfo?.isHost));
      if (res.ok) {
        setCopiedLatestClip(true);
        showToast(t('clipboard.imageCopied'), 'success');
        setTimeout(() => setCopiedLatestClip(false), 1600);
      } else if (res.method === 'unsupported') {
        showToast(t('app.openClipboardTabHttp'), 'warning');
      }
      return;
    }
    const ok = await copyToClipboard(latest.text);
    if (ok) {
      setCopiedLatestClip(true);
      showToast(copiedTextMsg, 'success');
      setTimeout(() => setCopiedLatestClip(false), 1600);
    }
  }, [clipboardItems, serverInfo?.isHost, showToast, t]);

  const handleSelectChatChannel = useCallback((channelId: string) => {
    setActiveChatChannelId(channelId);
    activeChatChannelIdRef.current = channelId;
    setUnreadByChannel((prev) => {
      if (!prev[channelId]) return prev;
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
  }, []);

  const handleTabChange = useCallback((tab: TabType) => {
    setActiveTab(tab);
    activeTabRef.current = tab;
    if (tab === 'chat') {
      setHasVisitedChat(true);
      const ch = activeChatChannelIdRef.current;
      setUnreadByChannel((prev) => {
        if (!prev[ch]) return prev;
        const next = { ...prev };
        delete next[ch];
        return next;
      });
    }
    try {
      localStorage.setItem('airbridge_active_tab', tab);
      window.history.replaceState(null, '', `#${tab}`);
    } catch { }
  }, []);

  const handleMessagePeer = useCallback((deviceId: string) => {
    handleSelectChatChannel(deviceId);
    handleTabChange('chat');
  }, [handleSelectChatChannel, handleTabChange]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  const dispatchUpload = useCallback((files: TraversedFile[], targetIds: string[] = [], encrypted = false) => {
    const hasFolder = files.some((item) => item.relativePath.includes('/'));
    const label = hasFolder
      ? `${files[0].relativePath.split('/')[0] || 'folder'} (${files.length.toLocaleString()} files)`
      : files.length === 1
      ? files[0].file.name
      : `${files.length} files`;
    enqueueUpload({
      items: files,
      sender: deviceName,
      label,
      targetIds,
      options: encrypted
        ? { e2ee: { passphrase: encryptPassphrase } }
        : serverInfo?.skipClientUploadHash
        ? { skipClientHash: true }
        : undefined,
    });
  }, [enqueueUpload, deviceName, encryptPassphrase, serverInfo?.skipClientUploadHash]);

  const [currentVaultDir, setCurrentVaultDir] = useState('');

  const handleGlobalUpload = useCallback((
    items: TraversedFile[] | FileList | File[],
    _isFromInput = false,
    explicitTargetIds?: string[],
    explicitTargetDir?: string
  ) => {
    if (!items || (items as any).length === 0) return;

    const precheck = validatePreUpload({
      isOfficeLocked,
      isHost: Boolean(serverInfo?.isHost),
      allowUploads: roomSettings.allowUploads,
      lockAction: 'stage',
    });
    if (!precheck.ok) {
      showToast(formatUploadValidationError(precheck, t), 'error');
      return;
    }

    let normalized: TraversedFile[] = [];
    if (items instanceof FileList) {
      normalized = extractFilesFromList(items);
    } else if (Array.isArray(items)) {
      if (items.length > 0 && 'relativePath' in items[0]) {
        normalized = items as TraversedFile[];
      } else {
        normalized = (items as File[]).map((f) => ({
          file: f,
          relativePath: (f as any).webkitRelativePath || f.name,
        }));
      }
    }

    if (normalized.length === 0) return;

    const { shareable: rawShareable, skippedHidden } = partitionHiddenFiles(normalized);
    if (rawShareable.length === 0) {
      showToast(t('app.hiddenFilesBlocked'), 'error');
      return;
    }

    const effectiveTargetDir = normalizeVaultDir(
      explicitTargetDir !== undefined
        ? explicitTargetDir
        : activeTabRef.current === 'files'
          ? currentVaultDir
          : ''
    );
    const shareable = effectiveTargetDir
      ? rawShareable.map((item) => ({
          ...item,
          relativePath: prefixUploadRelativePath(item.relativePath, effectiveTargetDir),
        }))
      : rawShareable;

    if (explicitTargetIds && explicitTargetIds.length > 0) {
      setSelectedTargetIds(explicitTargetIds);
    }

    const totalDropBytes = shareable.reduce((sum, item) => sum + (item.file.size || 0), 0);
    const capacity = evaluateStagingCapacity(totalDropBytes, serverInfo?.availableUploadBytes);
    if (instantSend && !encryptEnabled && stagedItems.length === 0 && !capacity.isOverCapacity) {
      const targetIds = explicitTargetIds && explicitTargetIds.length > 0 ? explicitTargetIds : selectedTargetIds;
      dispatchUpload(shareable, targetIds, false);
      if (activeTabRef.current !== 'files') {
        handleTabChange('files');
      }
      if (skippedHidden.length > 0) {
        showToast(
          t(skippedHidden.length === 1 ? 'app.skippedHiddenOne' : 'app.skippedHiddenMany', {
            count: skippedHidden.length.toLocaleString(),
          }),
          'info',
        );
      }
      return;
    }

    const { addedCount, duplicateCount } = stageFiles(shareable);
    void refreshInfo();
    const switchedFromOtherTab = activeTabRef.current !== 'files';
    if (switchedFromOtherTab) {
      handleTabChange('files');
    }

    if (duplicateCount > 0) {
      if (addedCount === 0) {
        showToast(
          t(duplicateCount === 1 ? 'app.skippedDuplicateOne' : 'app.skippedDuplicateMany', {
            count: duplicateCount.toLocaleString(),
          }),
          'info',
        );
      } else {
        const key =
          addedCount === 1
            ? duplicateCount === 1
              ? 'app.stagedWithSkippedDupOneOne'
              : 'app.stagedWithSkippedDupOneMany'
            : duplicateCount === 1
              ? 'app.stagedWithSkippedDupManyOne'
              : 'app.stagedWithSkippedDupManyMany';
        showToast(
          t(key, {
            added: addedCount.toLocaleString(),
            duplicates: duplicateCount.toLocaleString(),
          }),
          'info',
        );
      }
    } else if (skippedHidden.length > 0) {
      showToast(
        t(skippedHidden.length === 1 ? 'app.skippedHiddenOne' : 'app.skippedHiddenMany', {
          count: skippedHidden.length.toLocaleString(),
        }),
        'info',
      );
    } else if (switchedFromOtherTab && addedCount > 0) {
      showToast(
        t(addedCount === 1 ? 'app.stagedInTransferOne' : 'app.stagedInTransferMany', {
          count: addedCount.toLocaleString(),
        }),
        'info',
      );
    }
  }, [isOfficeLocked, serverInfo?.isHost, serverInfo?.availableUploadBytes, roomSettings.allowUploads, currentVaultDir, instantSend, encryptEnabled, stagedItems.length, selectedTargetIds, dispatchUpload, stageFiles, refreshInfo, handleTabChange, showToast, t]);

  const handleVaultUploadFiles = useCallback(
    (files: FileList | File[], targetDir?: string) => {
      handleGlobalUpload(files, true, undefined, targetDir);
    },
    [handleGlobalUpload]
  );

  useEffect(() => {
    stageIncomingFilesRef.current = handleGlobalUpload;
  }, [handleGlobalUpload]);

  const handleDirectFallbackToVault = useCallback(
    (items: DirectBatchComposerItem[], targetPeerId: string) => {
      stageIncomingFilesRef.current?.(items, false, [targetPeerId]);
    },
    []
  );

  // Window-level Drag & Drop detection
  useEffect(() => {
    let dragCounter = 0;

    const handleDragEnter = (e: DragEvent) => {
      e.preventDefault();
      dragCounter++;
      if (e.dataTransfer?.types?.includes('Files')) {
        setIsGlobalDragging(true);
      }
    };

    const handleDragLeave = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) {
        setIsGlobalDragging(false);
      }
    };

    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
    };

    const clearGlobalDragging = () => {
      dragCounter = 0;
      setIsGlobalDragging(false);
      setIsChatDraggingFiles(false);
    };

    const handleDrop = async (e: DragEvent) => {
      e.preventDefault();
      if (!e.dataTransfer) return;
      try {
        const scanned = await scanDataTransferItems(e.dataTransfer.items);
        if (scanned.length > 0) {
          handleGlobalUpload(scanned);
          return;
        }
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          handleGlobalUpload(extractFilesFromList(e.dataTransfer.files));
        }
      } catch (error) {
        if (error instanceof Error && error.message.trim()) {
          showToast(error.message, 'error', { lang: getFallbackLang(locale, true) });
        } else {
          showToast(t('app.droppedFilesReadError'), 'error');
        }
      }
    };

    const listeners: Array<[keyof WindowEventMap, EventListener, boolean?]> = [
      ['dragenter', handleDragEnter as EventListener],
      ['dragleave', handleDragLeave as EventListener],
      ['dragover', handleDragOver as EventListener],
      ['drop', clearGlobalDragging, true],
      ['drop', handleDrop as unknown as EventListener],
      ['dragend', clearGlobalDragging],
      ['blur', clearGlobalDragging],
    ];
    for (const [eventName, handler, capture] of listeners) {
      window.addEventListener(eventName, handler, capture);
    }

    return () => {
      for (const [eventName, handler, capture] of listeners) {
        window.removeEventListener(eventName, handler, capture);
      }
    };
  }, [handleGlobalUpload, locale, showToast, t]);

  const lastAnnouncedRoomFullRef = useRef<string | null>(null);
  const announcedApprovalIdsRef = useRef<Set<string>>(new Set());
  const announcedShareRequestIdsRef = useRef<Set<string>>(new Set());

  const kickedAnnouncement =
    !isConnected && connectionState === 'kicked'
      ? `${t('app.kickedTitle')}. ${kickedInfo?.message || lastCloseEvent?.reason || t('app.kickedDesc')} (Code 4004)`
      : null;
  const offlineAnnouncement =
    !isConnected && connectionState !== 'kicked' && connectionState !== 'room_full' && !roomFullInfo
      ? `${connectionState === 'offline' ? t('common.offline') : t('common.reconnecting')}. ${lastCloseEvent?.reason || t('app.offlineBanner')}${lastCloseEvent?.code ? ` (Code ${lastCloseEvent.code})` : ''}${connectionState === 'reconnecting' && reconnectAttempt > 0 ? ` · #${reconnectAttempt}` : ''}`
      : null;

  useStatusAnnouncement(kickedAnnouncement, 'assertive');
  useStatusAnnouncement(offlineAnnouncement, 'polite');

  useEffect(() => {
    if (!roomFullInfo) {
      lastAnnouncedRoomFullRef.current = null;
      return;
    }
    const summary = t('app.roomCapacityReached', {
      currentCount: roomFullInfo.currentCount,
      maxParticipants: roomFullInfo.maxParticipants,
      detail: roomFullInfo.message || t('app.roomCapacityReachedFallback'),
    });
    if (lastAnnouncedRoomFullRef.current !== summary) {
      lastAnnouncedRoomFullRef.current = summary;
      announceAssertive(summary);
    }
  }, [roomFullInfo, announceAssertive, t]);

  useEffect(() => {
    const pending = serverInfo?.isHost ? (serverInfo.pendingApprovalRequests || []) : [];
    const currentIds = new Set(pending.map((req) => req.id));
    for (const id of Array.from(announcedApprovalIdsRef.current)) {
      if (!currentIds.has(id)) {
        announcedApprovalIdsRef.current.delete(id);
      }
    }
    for (const req of pending) {
      if (!announcedApprovalIdsRef.current.has(req.id)) {
        announcedApprovalIdsRef.current.add(req.id);
        const matchCode = getPairingApprovalCode(req.id, serverInfo?.tlsFingerprint);
        const baseAnnouncement = t('app.connectionRequestAnnouncement', {
          name: req.name,
          ip: req.ip,
        });
        announceAssertive(
          matchCode
            ? `${baseAnnouncement} ${t('pairing.verifyCodeLabel')}: ${matchCode}.`
            : baseAnnouncement
        );
      }
    }
  }, [serverInfo?.isHost, serverInfo?.pendingApprovalRequests, serverInfo?.tlsFingerprint, announceAssertive, t]);

  useEffect(() => {
    const currentIds = new Set(visiblePendingShareRequests.map((entry) => entry.request.id));
    for (const id of Array.from(announcedShareRequestIdsRef.current)) {
      if (!currentIds.has(id)) {
        announcedShareRequestIdsRef.current.delete(id);
      }
    }
    for (const entry of visiblePendingShareRequests) {
      if (!announcedShareRequestIdsRef.current.has(entry.request.id)) {
        announcedShareRequestIdsRef.current.add(entry.request.id);
        announceAssertive(formatShareRequestAnnouncement(entry, t));
      }
    }
  }, [visiblePendingShareRequests, announceAssertive, t]);

  const chatPasteHandlerRef = useRef<((files: File[]) => boolean) | null>(null);
  const registerChatPasteHandler = useCallback((handler: ((files: File[]) => boolean) | null) => {
    chatPasteHandlerRef.current = handler;
  }, []);

  const handleUploadChatAttachments = useCallback(async (
    files: File[],
    targetId?: string | null,
    options?: ChatAttachmentUploadOptions
  ): Promise<ChatAttachment[] | null> => {
    if (!files || files.length === 0) return null;

    if (isOfficeLocked) {
      showToast(t('app.roomLockedStage'), 'error');
      return null;
    }
    if (!isConnected) {
      showToast(t('ws.notConnectedToRoom'), 'error');
      return null;
    }
    if (!serverInfo?.isHost && roomSettings.allowUploads === false) {
      showToast(t('app.uploadsDisabledByHost'), 'error');
      return null;
    }
    if (!serverInfo?.isHost && roomSettings.allowChat === false) {
      showToast(t('ws.chatDisabledByHost'), 'error');
      return null;
    }

    const normalized: TraversedFile[] = files.map((file) => ({
      file,
      relativePath: file.name,
    }));
    const { shareable, skippedHidden } = partitionHiddenFiles(normalized);
    if (shareable.length === 0) {
      showToast(t('app.hiddenFilesBlocked'), 'error');
      return null;
    }
    if (skippedHidden.length > 0) {
      showToast(
        t(skippedHidden.length === 1 ? 'app.skippedHiddenOne' : 'app.skippedHiddenMany', {
          count: skippedHidden.length.toLocaleString(),
        }),
        'info',
      );
    }

    const trimmedTargetId = typeof targetId === 'string' ? targetId.trim() : '';
    const cleanTargetId =
      trimmedTargetId && trimmedTargetId !== ROOM_BROADCAST_CHANNEL ? trimmedTargetId : null;

    const { uploadChatAttachmentsWithPreflight } = await import('./utils/chatAttachmentUpload');
    const result = await uploadChatAttachmentsWithPreflight({
      items: shareable,
      sender: deviceName || 'Unknown Device',
      recipients: cleanTargetId ? [cleanTargetId] : null,
      preflightUrl: serverUrl('/api/upload-preflight'),
      preflightStatusUrl: (sessionId) =>
        serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/status?waitMs=5000`),
      uploadUrl: serverUrl('/api/upload'),
      getAuthHeaders,
      translatePreflightError: (errorCode, fallback) =>
        translatePreflightError(locale, errorCode, fallback),
      signal: options?.signal,
      onProgress: options?.onProgress,
    });

    if (result.status === 'cancelled') {
      return null;
    }
    if (result.status === 'failed') {
      showToast(
        activeTabRef.current === 'chat'
          ? result.error
          : `${t('chat.uploadFailedBackground')}: ${result.error}`,
        'error',
      );
      return null;
    }
    void refreshInfo();
    return result.attachments;
  }, [
    isOfficeLocked,
    isConnected,
    serverInfo?.isHost,
    roomSettings.allowUploads,
    roomSettings.allowChat,
    deviceName,
    locale,
    refreshInfo,
    showToast,
    t,
  ]);

  const handleClipboardFilePaste = (clipboardData: DataTransfer | null): boolean => {
    const pastedFiles = extractFilesFromClipboardData(clipboardData);
    if (pastedFiles.length === 0) return false;

    if (isOfficeLocked) {
      showToast(t('app.roomLockedPaste'), 'error');
      return true;
    }
    if (!isConnected) {
      showToast(t('ws.notConnectedToRoom'), 'error');
      return true;
    }
    if (!serverInfo?.isHost && roomSettings.allowUploads === false) {
      showToast(t('app.uploadsDisabledByHost'), 'error');
      return true;
    }

    if (activeTabRef.current === 'chat' && chatPasteHandlerRef.current) {
      if (chatPasteHandlerRef.current(pastedFiles)) {
        return true;
      }
    }

    handleGlobalUpload(pastedFiles);
    return true;
  };

  const globalPasteHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  useEffect(() => {
    globalPasteHandlerRef.current = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;

      if (handleClipboardFilePaste(e.clipboardData)) {
        e.preventDefault();
        return;
      }

      if (isEditableElement(e.target)) {
        return;
      }

      if (isOfficeLocked || !isConnected) return;
      if (!serverInfo?.isHost && roomSettings.allowClipboard === false) return;

      const text = e.clipboardData?.getData('text/plain') || e.clipboardData?.getData('text');
      if (text && text.trim()) {
        e.preventDefault();
        if (sendClipboard(text)) {
          lastSyncedClipRef.current = text;
        }
      }
    };
  });

  // Window-level Paste detection for screenshots, files, and non-input text sync
  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      globalPasteHandlerRef.current(e);
    };
    window.addEventListener('paste', onWindowPaste);
    return () => {
      window.removeEventListener('paste', onWindowPaste);
    };
  }, []);

  const executeUpload = async (
    files: TraversedFile[],
    explicitTargetIds?: string[],
    options?: { silent?: boolean },
  ): Promise<boolean> => {
    if (!files || files.length === 0) return false;

    const totalBytes = files.reduce((sum, item) => sum + (item.file.size || 0), 0);
    const precheck = validatePreUpload({
      isOfficeLocked,
      isHost: Boolean(serverInfo?.isHost),
      allowUploads: roomSettings.allowUploads,
      lockAction: 'send',
      totalBytes,
      availableUploadBytes: serverInfo?.availableUploadBytes,
      checkEncryption: true,
      encryptEnabled,
      encryptPassphrase,
    });
    if (!precheck.ok) {
      if (!options?.silent) {
        showToast(formatUploadValidationError(precheck, t), 'error');
      }
      return false;
    }

    const targetIds = explicitTargetIds && explicitTargetIds.length > 0 ? explicitTargetIds : selectedTargetIds;
    dispatchUpload(files, targetIds, encryptEnabled);
    return true;
  };

  const handleSendCameraSnap = async (files: TraversedFile[]) => {
    const { executeGuardedCameraSnapSubmission } = await import('./utils/cameraSnap');
    return executeGuardedCameraSnapSubmission({
      files,
      isOfficeLocked,
      isHost: Boolean(serverInfo?.isHost),
      allowUploads: roomSettings.allowUploads,
      availableUploadBytes: serverInfo?.availableUploadBytes,
      currentVaultDir,
      selectedTargetIds,
      instantSend,
      stagedItemCount: stagedItems.length,
      stagedTotalBytes: summarizeStagedItems(stagedItems).totalBytes,
      encryptEnabled,
      encryptPassphrase,
      t,
      executeUpload,
      stageUpload: handleGlobalUpload,
    });
  };

  const handleSendStaged = async () => {
    if (isSendingStaged || stagedItems.length === 0) return;

    const { totalBytes } = summarizeStagedItems(stagedItems);
    const precheck = validatePreUpload({
      isOfficeLocked,
      isHost: Boolean(serverInfo?.isHost),
      allowUploads: roomSettings.allowUploads,
      lockAction: 'send',
      totalBytes,
      availableUploadBytes: serverInfo?.availableUploadBytes,
      checkEncryption: true,
      encryptEnabled,
      encryptPassphrase,
    });
    if (!precheck.ok) {
      showToast(formatUploadValidationError(precheck, t), 'error');
      return;
    }

    const batchToSend: TraversedFile[] = stagedItems.map((item) => ({
      file: item.file,
      relativePath: item.relativePath,
    }));

    setIsSendingStaged(true);
    try {
      const dispatched = await executeUpload(batchToSend);
      if (dispatched) {
        clearStagedItems();
      }
    } finally {
      setIsSendingStaged(false);
    }
  };

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const handleInstalled = () => {
      setDeferredPrompt(null);
      setIsPwaStandalone(true);
    };
    window.addEventListener('beforeinstallprompt', handler);
    window.addEventListener('appinstalled', handleInstalled);

    const standaloneMedia =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)')
        : null;
    const handleDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setIsPwaStandalone(true);
        setDeferredPrompt(null);
      } else {
        setIsPwaStandalone(isStandaloneDisplayMode());
      }
    };
    if (standaloneMedia && typeof standaloneMedia.addEventListener === 'function') {
      standaloneMedia.addEventListener('change', handleDisplayModeChange);
    }

    return () => {
      window.removeEventListener('beforeinstallprompt', handler);
      window.removeEventListener('appinstalled', handleInstalled);
      if (standaloneMedia && typeof standaloneMedia.removeEventListener === 'function') {
        standaloneMedia.removeEventListener('change', handleDisplayModeChange);
      }
    };
  }, []);

  const handleInstallPwa = async () => {
    const promptEvent = deferredPrompt;
    const outcome = await triggerPwaInstallPrompt(promptEvent, () => {
      setDeferredPrompt((current) => (current === promptEvent ? null : current));
    });
    if (outcome === 'accepted') {
      showToast(t('app.airbridgeInstalled'), 'success');
      return;
    }
    if (outcome === 'unavailable' || outcome === 'error') {
      const hintKey = getPwaInstallHintKey({ isAndroid, isIos: isIosDevice() });
      showToast(t(hintKey), 'info');
    }
  };

  const islandToggleRef = useRef<(() => HTMLElement | null) | null>(null);
  const setIslandToggle = useCallback((fn: (() => HTMLElement | null) | null) => {
    islandToggleRef.current = fn;
  }, []);
  const getIslandToggle = () => islandToggleRef.current?.() ?? null;
  const { scheduleFocus } = useFocusTransition();

  const focusMainFallback = () => {
    focusFallbackElement();
    return null;
  };

  const handleDismissPwaBanner = () => {
    persistPwaInstallDismissed();
    setIsPwaBannerDismissed(true);
    scheduleFocus(null, { fallback: focusMainFallback });
  };

  const pwaInstallMode = resolvePwaInstallBannerMode({
    hasDeferredPrompt: Boolean(deferredPrompt),
    isStandalone: isPwaStandalone,
    isDismissed: isPwaBannerDismissed,
    isIosSafari: isIosSafariBrowser(),
  });

  const cleanDevices = deduplicateDevices(devices);
  const {
    peerPreferences,
    toggleFavoritePeer,
    setPeerNickname,
    clearFavoritePeer,
    restorePeerPreference,
  } = usePeerPreferences(cleanDevices, { hydratedPeerPreferences });
  useEffect(() => {
    clearFavoritePeerRef.current = clearFavoritePeer;
  }, [clearFavoritePeer]);
  const remoteDevices = cleanDevices.filter((d) => d.id !== myDeviceId);
  const offlineFavorites = getOfflineFavorites(
    new Set([
      ...remoteDevices.map((d) => d.id),
      ...pendingRoomDirectoryRemovals.map((entry) => entry.deviceId),
    ]),
    peerPreferences,
    myDeviceId
  );
  const isUploading = transferJobs.some(
    (job) => job.kind === 'upload' && (job.status === 'queued' || job.status === 'active')
  );
  const showFirstRunPairingStage =
    remoteDevices.length === 0 &&
    offlineFavorites.length === 0 &&
    pendingRoomDirectoryRemovals.length === 0 &&
    !pairingStageDismissed &&
    !isUploading &&
    stagedItems.length === 0;

  const wasWaitingForFirstPeerRef = useRef(false);
  useEffect(() => {
    if (isConnected && remoteDevices.length === 0) {
      wasWaitingForFirstPeerRef.current = true;
      return;
    }
    if (remoteDevices.length > 0 && wasWaitingForFirstPeerRef.current) {
      wasWaitingForFirstPeerRef.current = false;
      const joinedPeer = remoteDevices[0];
      const joinedDirEntry = joinedPeer
        ? roomDirectory.find((entry) => entry.deviceId === joinedPeer.id)
        : undefined;
      const joinedPeerLabel = joinedPeer
        ? resolvePeerLabel(
            {
              id: joinedPeer.id,
              name: joinedPeer.name,
              roomAlias: joinedPeer.roomAlias ?? joinedDirEntry?.roomAlias ?? null,
              lastKnownName: joinedDirEntry?.lastKnownName ?? null,
            },
            peerPreferences[joinedPeer.id]
          ).displayName
        : '';
      const msg =
        remoteDevices.length === 1 && joinedPeerLabel
          ? t('app.peerConnectedReady', { name: joinedPeerLabel })
          : t('app.peersConnectedReady', { count: remoteDevices.length });
      showToast(msg, 'success');
    }
  }, [isConnected, peerPreferences, remoteDevices, roomDirectory, showToast, t]);

  const handleReopenPairingStage = () => {
    setPairingStageDismissed(false);
    handleTabChange('files');
  };

  const {
    files: vaultFilesList,
    status: vaultStatus,
    error: vaultError,
    isRefreshing: isRefreshingVault,
    removeFilesOptimistically,
    refreshFiles: refreshVaultFiles,
    retryFiles: retryVaultFiles,
  } = useVaultFiles(recentUploadedFiles, isConnected);

  useEffect(() => {
    const handleHashChange = () => {
      try {
        const hash = window.location.hash.replace('#', '').toLowerCase();
        if (hash === 'tools' || hash === 'clipboard' || hash === 'chat' || hash === 'files') {
          setActiveTab(hash as TabType);
        } else if (hash === 'airdrop') {
          setActiveTab('files');
        }
      } catch { }
    };

    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('airbridge_active_tab', activeTab);
      if (!window.location.hash) {
        window.history.replaceState(null, '', `#${activeTab}`);
      }
    } catch { }
  }, [activeTab]);

  const showDeduplicatedShareNotice = useCallback(
    (key: 'app.shareStorageFailed' | 'app.enterPinToCompleteShare', tone: 'error' | 'info') => {
      const now = Date.now();
      const last = lastShareNoticeRef.current;
      if (last && last.key === key && now - last.at < 1500) {
        return;
      }
      lastShareNoticeRef.current = { key, at: now };
      showToast(t(key), tone);
    },
    [showToast, t],
  );

  const consumePendingShares = useCallback(() => {
    if (!isAuthenticated || isOfficeLocked) return;
    if (isConsumingShareRef.current) {
      pendingShareRecheckRef.current = true;
      return;
    }
    isConsumingShareRef.current = true;

    loadShareTarget()
      .then(async ({ consumeStagedShares, formatSharedText }) => {
        const records = await consumeStagedShares();
        const deepLinkShares = pendingDeepLinkShareRef.current.splice(0);
        if (records.length === 0 && deepLinkShares.length === 0) return;

        const stagedFiles: TraversedFile[] = [];
        const textSnippets: string[] = [];
        let shortcutUploadedCount = 0;

        for (const deepLink of deepLinkShares) {
          const deepLinkText = formatSharedText({
            title: deepLink.shareTitle || undefined,
            text: deepLink.shareText || undefined,
            url: deepLink.shareUrl || undefined,
          });
          if (deepLinkText) textSnippets.push(deepLinkText);
          if (deepLink.shortcutUploadedCount) {
            shortcutUploadedCount += deepLink.shortcutUploadedCount;
          }
        }

        for (const rec of records) {
          if (Array.isArray(rec.files)) {
            for (const f of rec.files) {
              if (f instanceof File) stagedFiles.push({ file: f, relativePath: f.name || 'shared-file' });
            }
          }
          const formatted = formatSharedText(rec);
          if (formatted) textSnippets.push(formatted);
        }

        if (textSnippets.length > 0) {
          const combinedText = textSnippets.join('\n\n');
          const canUseClipboard = Boolean(serverInfo?.isHost || roomSettings.allowClipboard !== false);
          if (canUseClipboard) {
            setSharedClipboardDraft(combinedText);
            if (stagedFiles.length === 0 && shortcutUploadedCount === 0) {
              handleTabChange('clipboard');
              showToast(t('app.sharedContentReadySync'), 'info');
            }
          } else {
            setSharedChatDraft(combinedText);
            if (stagedFiles.length === 0 && shortcutUploadedCount === 0) {
              handleTabChange('chat');
              showToast(t('app.sharedContentReadySend'), 'info');
            }
          }
        }

        if (stagedFiles.length > 0) {
          handleTabChange('files');
          stageIncomingFilesRef.current?.(stagedFiles);
          showToast(
            t(stagedFiles.length === 1 ? 'app.stagedSharedOne' : 'app.stagedSharedMany', {
              count: stagedFiles.length.toLocaleString(),
            }),
            'info',
          );
        } else if (shortcutUploadedCount > 0) {
          handleTabChange('files');
          showToast(
            t(shortcutUploadedCount === 1 ? 'app.shortcutUploadedOne' : 'app.shortcutUploadedMany', {
              count: shortcutUploadedCount.toLocaleString(),
            }),
            'success',
          );
        }
      })
      .finally(() => {
        isConsumingShareRef.current = false;
        if (pendingShareRecheckRef.current) {
          pendingShareRecheckRef.current = false;
          consumePendingSharesRef.current();
        }
      });
  }, [isAuthenticated, isOfficeLocked, serverInfo?.isHost, roomSettings.allowClipboard, handleTabChange, showToast, t]);

  useEffect(() => {
    consumePendingSharesRef.current = consumePendingShares;
  }, [consumePendingShares]);

  const handleRuntimeShareLaunch = useCallback(
    (shareState: ShareQueryState) => {
      const hasDeepLinkPayload = Boolean(
        shareState.shareTitle ||
          shareState.shareText ||
          shareState.shareUrl ||
          shareState.shortcutUploadedCount,
      );
      if (shareState.shareError === 'storage_failed') {
        showDeduplicatedShareNotice('app.shareStorageFailed', 'error');
        return;
      }
      if (!shareState.shareTarget && !hasDeepLinkPayload) return;
      if (hasDeepLinkPayload) {
        pendingDeepLinkShareRef.current.push(shareState);
      }
      if (isOfficeLocked) {
        showDeduplicatedShareNotice('app.enterPinToCompleteShare', 'info');
        return;
      }
      if (isAuthenticated) {
        consumePendingShares();
      }
    },
    [isAuthenticated, isOfficeLocked, consumePendingShares, showDeduplicatedShareNotice],
  );

  useEffect(() => {
    handleRuntimeShareLaunchRef.current = handleRuntimeShareLaunch;
  }, [handleRuntimeShareLaunch]);

  // Notify user if they shared content on initial load while Office PIN lock is active
  useEffect(() => {
    if (initialShareTarget && isOfficeLocked) {
      showDeduplicatedShareNotice('app.enterPinToCompleteShare', 'info');
    }
  }, [initialShareTarget, isOfficeLocked, showDeduplicatedShareNotice]);

  // Consume staged IndexedDB share target payloads once the session is authenticated
  useEffect(() => {
    consumePendingShares();
  }, [consumePendingShares]);

  // Handle initial share params and listen for runtime share launches via Launch Handler API, Service Worker messages, and window focus fallback
  useEffect(() => {
    let active = true;

    void loadShareTarget().then(({ readAndClearShareQueryParams }) => {
      if (!active || hasHandledInitialShareRef.current) return;
      hasHandledInitialShareRef.current = true;
      const initial = readAndClearShareQueryParams();
      const hasDeepLinkPayload = Boolean(
        initial.shareTitle ||
          initial.shareText ||
          initial.shareUrl ||
          initial.shortcutUploadedCount,
      );
      if (initial.shareTarget || hasDeepLinkPayload) {
        setInitialShareTarget(
          initial.shareTarget ?? (initial.shortcutUploadedCount ? 'files' : 'text'),
        );
      }
      if (initial.shareError || initial.shareTarget || hasDeepLinkPayload) {
        handleRuntimeShareLaunchRef.current(initial);
      }
    });

    const launchQueue = (window as Window & { launchQueue?: LaunchQueueLike }).launchQueue;
    if (launchQueue && typeof launchQueue.setConsumer === 'function') {
      launchQueue.setConsumer((launchParams) => {
        if (!active) return;
        const targetUrl = launchParams?.targetURL;
        if (!targetUrl) return;
        void loadShareTarget().then(({ parseShareQueryParams }) => {
          if (!active) return;
          const parsed = parseShareQueryParams(targetUrl);
          const hasDeepLinkPayload = Boolean(
            parsed.shareTitle ||
              parsed.shareText ||
              parsed.shareUrl ||
              parsed.shortcutUploadedCount,
          );
          if (parsed.shareTarget || parsed.shareError || hasDeepLinkPayload) {
            handleRuntimeShareLaunchRef.current(parsed);
          }
        });
      });
    }

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (!active) return;
      void loadShareTarget().then(({ parseServiceWorkerShareMessage }) => {
        if (!active) return;
        const parsed = parseServiceWorkerShareMessage(event);
        if (parsed) {
          handleRuntimeShareLaunchRef.current(parsed);
        }
      });
    };

    const swContainer = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (swContainer && typeof swContainer.addEventListener === 'function') {
      swContainer.addEventListener('message', handleServiceWorkerMessage);
    }

    const handleWindowFocusCheck = () => {
      if (!active) return;
      consumePendingSharesRef.current();
    };

    const handleVisibilityChange = () => {
      if (!active || document.visibilityState !== 'visible') return;
      consumePendingSharesRef.current();
    };

    window.addEventListener('focus', handleWindowFocusCheck);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      active = false;
      if (swContainer && typeof swContainer.removeEventListener === 'function') {
        swContainer.removeEventListener('message', handleServiceWorkerMessage);
      }
      window.removeEventListener('focus', handleWindowFocusCheck);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const deviceApproveButtonRef = useRef<HTMLButtonElement | null>(null);
  const shareAcceptButtonRef = useRef<HTMLButtonElement | null>(null);

  const scheduleApprovalFocus = (
    hasMoreCurrent: boolean,
    currentRef: React.RefObject<HTMLButtonElement | null>,
    hasOther: boolean,
    otherRef: React.RefObject<HTMLButtonElement | null>
  ) => {
    scheduleFocus(
      () => (hasMoreCurrent ? currentRef.current : hasOther ? otherRef.current : null),
      { fallback: focusMainFallback }
    );
  };

  const resolveDeviceApproval = async (reqId: string, approved: boolean) => {
    if (isApprovingReq) return;
    const hasMore = (serverInfo?.pendingApprovalRequests?.length ?? 0) > 1;
    const hasShare = visiblePendingShareRequests.length > 0;
    setIsApprovingReq(true);
    try {
      await handleApproveDevice(reqId, approved);
    } finally {
      setIsApprovingReq(false);
      scheduleApprovalFocus(hasMore, deviceApproveButtonRef, hasShare, shareAcceptButtonRef);
    }
  };

  const resolveShareApproval = async (linkId: string, requestId: string, decision: 'accept' | 'decline') => {
    const hasMore = visiblePendingShareRequests.length > 1;
    const hasDevice = (serverInfo?.pendingApprovalRequests?.length ?? 0) > 0;
    try {
      await decideShareRequest(linkId, requestId, decision);
    } finally {
      scheduleApprovalFocus(hasMore, shareAcceptButtonRef, hasDevice, deviceApproveButtonRef);
    }
  };

  const isDark = theme === 'dark';
  const activeTransferJob =
    transferJobs.find((job) => job.status === 'active') ||
    transferJobs.find((job) => job.status === 'queued') ||
    null;

  return (
    <MotionConfig reducedMotion={uiPrefs.reducedMotion ? 'always' : 'user'}>
    <LazyMotion features={loadMotionFeatures} strict>
    <div
      className="min-h-screen flex flex-col font-sans selection:bg-[#3B82F6] selection:text-white relative overflow-x-hidden transition-colors duration-150"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      <SkipLink />

      {/* Non-Occluding Drag & Drop Frame */}
      {isGlobalDragging && !isChatDraggingFiles && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 pointer-events-none flex items-end justify-center pb-6 px-4">
              <InlineLoadingShell title={t('fileTransfer.dragOverlayTitle')} />
            </div>
          }
        >
          <DragDropPortal isDragging targetCount={selectedTargetIds.length} />
        </Suspense>
      )}

      {/* Floating Apple Dynamic Island */}
      <Header
        isConnected={isConnected}
        connectionState={connectionState}
        devices={cleanDevices}
        myDeviceId={myDeviceId}
        serverInfo={serverInfo}
        deviceName={deviceName}
        officeSecurityEnabled={officeSecurityEnabled}
        officePin={officePin}
        roomSettings={roomSettings}
        uiPrefs={effectiveUiPrefs}
        onUpdateUiPrefs={updateUiPrefs}
        onUpdateRoomSettings={updateRoomSettings}
        onKickDevice={kickDevice}
        peerPreferences={peerPreferences}
        onToggleFavoritePeer={toggleFavoritePeer}
        onSetPeerNickname={setPeerNickname}
        theme={theme}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        chatCount={chatMessages.length}
        clipboardCount={clipboardItems.length}
        latestClipboard={clipboardItems[0] || null}
        isTransferring={Boolean(activeTransferJob)}
        transferProgress={activeTransferJob?.percent ?? 0}
        transferFileName={activeTransferJob?.currentFileName || activeTransferJob?.label}
        transferSpeedMBs={activeTransferJob?.speedMBs}
        transferElapsedSecs={activeTransferJob?.elapsedSecs}
        activeToast={activeToast}
        undoToasts={undoToasts}
        isUndoPaused={isUndoPaused}
        isUndoPinned={isUndoPinned}
        isUndoExpiringSoon={isUndoExpiringSoon}
        onPauseStandardToast={pauseStandardToastTimer}
        onResumeStandardToast={resumeStandardToastTimer}
        onPauseUndoTimers={pauseUndoTimers}
        onResumeUndoTimers={resumeUndoTimers}
        onSetUndoPinned={setUndoPinned}
        onToggleTheme={toggleTheme}
        onOpenQR={() => setIsQrOpen(true)}
        onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
        onReconnect={retryConnection}
        onOpenSecuritySettings={() => openOfficeSecuritySettings()}
        onOpenCommandPalette={() => setIsCommandOpen(true)}
        onIslandToggleTarget={setIslandToggle}
        onUpdateName={updateDeviceName}
        onRingDevice={ringDevice}
        onPingMac={pingHost}
        onShowToast={showToast}
      />

      {/* Centered Single-Focus Content */}
      <main
        id="main-content"
        tabIndex={-1}
        className={`ab-main-container relative z-10 flex-1 max-w-5xl w-full mx-auto px-3.5 sm:px-6 pt-16 sm:pt-24 ${transferJobs.length > 0 ? 'pb-48 md:pb-44' : 'pb-28 md:pb-12'} space-y-6 focus:outline-none`}
      >
        {/* Persistent Removed by Host (4004) Banner */}
        {!isConnected && connectionState === 'kicked' && (
          <ConnectionStatusBanner
            role="region"
            ariaLabel={t('app.removedByHostAria')}
            borderClassName="border-rose-500/40"
            iconTone="danger"
            icon={<UserX className="w-5 h-5" aria-hidden="true" />}
            title={t('app.kickedTitle')}
            description={kickedInfo?.message || lastCloseEvent?.reason || t('app.kickedDesc')}
            code={4004}
            primaryActionLabel={t('app.rejoin')}
            diagnosticsLabel={t('header.diagnostics')}
            onPrimaryAction={retryConnection}
            onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
          />
        )}

        {/* Room Full Capacity Notice (4003) */}
        {(roomFullInfo || (!isConnected && connectionState === 'room_full')) && (
          <ConnectionStatusBanner
            role="region"
            ariaLabel={t('app.roomFullTitle')}
            borderClassName="border-amber-500/40"
            iconTone="warning"
            icon={<Users className="w-5 h-5" aria-hidden="true" />}
            title={
              roomFullInfo
                ? `${t('app.roomFullTitle')} (${roomFullInfo.currentCount}/${roomFullInfo.maxParticipants})`
                : t('app.roomFullTitle')
            }
            description={
              roomFullInfo
                ? t('app.roomFullDesc', { limit: roomFullInfo.maxParticipants })
                : lastCloseEvent?.reason || t('app.roomFullDesc', { limit: '' })
            }
            primaryActionLabel={t('common.retry')}
            diagnosticsLabel={t('header.diagnostics')}
            onPrimaryAction={retryConnection}
            onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
          />
        )}

        {/* Terminal Server Stopped (4006) Banner */}
        {!isConnected && connectionState === 'server_stopped' && (
          <ConnectionStatusBanner
            role="alert"
            ariaLabel={t('app.serverStoppedTitle')}
            borderClassName="border-rose-500/40"
            iconTone="danger"
            icon={<Power className="w-5 h-5" aria-hidden="true" />}
            title={t('app.serverStoppedTitle')}
            description={t('app.serverStoppedDesc')}
            code={4006}
            primaryActionLabel={t('troubleshooter.reconnect')}
            diagnosticsLabel={t('header.diagnostics')}
            onPrimaryAction={retryConnection}
            onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
          />
        )}

        {/* Server Restarting / Port Migration Banner (4005) */}
        {((!isConnected && connectionState === 'restarting') || serverRestartInfo?.manualFallback) && (
          <ConnectionStatusBanner
            role="status"
            ariaLabel={t('app.serverRestartingTitle')}
            borderClassName="border-amber-500/40"
            iconTone="warning"
            icon={<RefreshCw className="w-5 h-5" aria-hidden="true" />}
            title={t('app.serverRestartingTitle')}
            description={
              serverRestartInfo
                ? t('app.serverRestartingDesc', { url: serverRestartInfo.targetOrigin })
                : lastCloseEvent?.reason || t('networkSettings.restarting')
            }
            code={4005}
            extraDescription={
              serverRestartInfo?.manualFallback && serverRestartInfo.isHttpsTarget ? (
                <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                  {t('app.serverRestartingHttpsFallback')}
                </p>
              ) : undefined
            }
            actions={
              <>
                {serverRestartInfo && !serverRestartInfo.isSameOrigin && (
                  <a
                    href={serverRestartInfo.targetUrl}
                    className="ab-btn ab-btn-primary text-xs h-9 px-4 flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('app.openNewAddress')}</span>
                  </a>
                )}
                {serverRestartInfo?.isHttpsTarget && (
                  <a
                    href={serverRestartInfo.fallbackHttpUrl}
                    className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('app.openHttpFallback', { port: serverRestartInfo.httpPort })}</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={retryConnection}
                  className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('troubleshooter.reconnect')}</span>
                </button>
              </>
            }
          />
        )}

        {/* Persistent Offline / Reconnecting Recovery Banner */}
        {!isConnected &&
          connectionState !== 'kicked' &&
          connectionState !== 'room_full' &&
          connectionState !== 'server_stopped' &&
          connectionState !== 'restarting' &&
          !roomFullInfo && (
          <ConnectionStatusBanner
            role="region"
            ariaLabel={t('common.disconnected')}
            borderClassName="border-amber-500/40"
            paddingClassName="p-4 sm:p-5"
            iconTone={connectionState === 'offline' ? 'danger' : 'warning'}
            icon={<WifiOff className="w-5 h-5" aria-hidden="true" />}
            title={connectionState === 'offline' ? t('common.offline') : t('common.reconnecting')}
            description={
              <>
                {lastCloseEvent?.reason ? (
                  <span lang={getFallbackLang(locale, true)}>{lastCloseEvent.reason}</span>
                ) : (
                  t('app.offlineBanner')
                )}
                {lastCloseEvent?.code ? (
                  <>
                    {' '}
                    <span>{t('app.closeCode', { code: lastCloseEvent.code })}</span>
                  </>
                ) : (
                  ''
                )}
                {connectionState === 'reconnecting' && reconnectAttempt > 0 ? ` · #${reconnectAttempt}` : ''}
              </>
            }
            primaryActionLabel={t('troubleshooter.reconnect')}
            diagnosticsLabel={t('header.diagnostics')}
            onPrimaryAction={retryConnection}
            onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
          />
        )}
        {/* Live Host Connection & Share Link Access Approval Banners */}
        {[
          serverInfo?.isHost && serverInfo.pendingApprovalRequests && serverInfo.pendingApprovalRequests.length > 0
            ? (() => {
                const firstReq = serverInfo.pendingApprovalRequests[0];
                const matchCode = getPairingApprovalCode(firstReq.id, serverInfo?.tlsFingerprint);
                return {
                  key: 'host-approval-banner',
                  ariaLabel: t('app.hostApprovalRequestAria'),
                  icon: <Users className="w-4 h-4" aria-hidden="true" />,
                  title: t('app.connectionRequestTitle', { count: serverInfo.pendingApprovalRequests.length }),
                  matchCode,
                  matchCodeLabel: t('pairing.verifyCodeLabel'),
                  matchCodeHint: t('pairing.verifyCodeHint'),
                  actor: firstReq.name,
                  detail: t('app.connectionRequestVerifiedPin', { ip: firstReq.ip }),
                  approveRef: deviceApproveButtonRef,
                  disabled: isApprovingReq,
                  busy: isApprovingReq,
                  approveIcon: <UserCheck className="w-3.5 h-3.5" aria-hidden="true" />,
                  approveLabel: t('app.approve'),
                  denyIcon: <UserX className="w-3.5 h-3.5" aria-hidden="true" />,
                  denyLabel: t('app.deny'),
                  onApprove: () => void resolveDeviceApproval(firstReq.id, true),
                  onDeny: () => void resolveDeviceApproval(firstReq.id, false),
                };
              })()
            : null,
          visiblePendingShareRequests.length > 0
            ? (() => {
                const firstEntry = visiblePendingShareRequests[0];
                return {
                  key: 'share-approval-banner',
                  ariaLabel: t('app.shareApprovalRequestAria'),
                  icon: <Link2 className="w-4 h-4" aria-hidden="true" />,
                  title: t('app.shareRequestTitle', { count: visiblePendingShareRequests.length }),
                  matchCode: '',
                  matchCodeLabel: '',
                  matchCodeHint: '',
                  actor: firstEntry.request.deviceLabel,
                  detail: formatShareRequestActionText(firstEntry, t),
                  approveRef: shareAcceptButtonRef,
                  disabled: Boolean(decidingShareRequestId),
                  busy: decidingShareRequestId === firstEntry.request.id,
                  approveIcon: <Check className="w-3.5 h-3.5" aria-hidden="true" />,
                  approveLabel: t('common.accept'),
                  denyIcon: null,
                  denyLabel: t('incomingTransfer.decline'),
                  onApprove: () => void resolveShareApproval(firstEntry.link.id, firstEntry.request.id, 'accept'),
                  onDeny: () => void resolveShareApproval(firstEntry.link.id, firstEntry.request.id, 'decline'),
                };
              })()
            : null,
        ].map((banner, idx) => (
          <AnimatePresence key={idx}>
            {banner && (
              <m.div
                key={banner.key}
                role="region"
                aria-label={banner.ariaLabel}
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8, transition: { duration: 0.16 } }}
                transition={{ duration: 0.18 }}
                className="ab-card p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
                style={{ borderColor: 'var(--accent)' }}
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div
                    className="w-9 h-9 mt-0.5 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    {banner.icon}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
                        {banner.title}
                      </h2>
                      {banner.matchCode && (
                        <span
                          data-testid="host-approval-banner-sas"
                          title={banner.matchCodeHint}
                          className="inline-flex items-center px-2 py-0.5 rounded-md font-mono text-xs font-bold tracking-wider tabular-nums shrink-0"
                          style={{
                            background: 'var(--accent-soft)',
                            color: 'var(--accent)',
                            border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                          }}
                        >
                          {banner.matchCodeLabel}: {banner.matchCode}
                        </span>
                      )}
                    </div>
                    <p className="text-xs break-words mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                      <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>{banner.actor}</span>{' '}
                      {banner.detail}
                    </p>
                    {banner.matchCode && banner.matchCodeHint && (
                      <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                        {banner.matchCodeHint}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 self-stretch sm:self-auto shrink-0 justify-end">
                  <button
                    ref={banner.approveRef}
                    type="button"
                    disabled={banner.disabled}
                    onClick={banner.onApprove}
                    className="ab-btn ab-btn-success flex-1 sm:flex-none text-xs h-8 px-3.5"
                  >
                    {banner.busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : banner.approveIcon}
                    <span>{banner.approveLabel}</span>
                  </button>
                  <button
                    type="button"
                    disabled={banner.disabled}
                    onClick={banner.onDeny}
                    className="ab-btn ab-btn-danger text-xs h-8 px-3"
                  >
                    {banner.denyIcon}
                    <span>{banner.denyLabel}</span>
                  </button>
                </div>
              </m.div>
            )}
          </AnimatePresence>
        ))}

        {/* PWA Install Banner (Desktop Chromium, Android, and iOS Safari) */}
        {pwaInstallMode !== 'hidden' && (
          <Suspense fallback={<InlineLoadingShell title={t('app.installBannerTitle')} />}>
            <PwaInstallBanner
              mode={pwaInstallMode}
              isMobile={isAndroid || isMobileDevice()}
              capabilities={serverInfo?.capabilities}
              onInstall={handleInstallPwa}
              onDismiss={handleDismissPwaBanner}
            />
          </Suspense>
        )}

        {/* Tab Views: immediate mount with crisp fade (no blank wait frame) */}
        {activeTab === 'files' && (
          <m.div
            key="files"
            {...TAB_PANEL_MOTION}
            className="space-y-8"
          >
            {showFirstRunPairingStage ? (
              <Suspense
                fallback={
                  <TabLoadingShell
                    title={t('pairing.heading')}
                    onCancel={() => setPairingStageDismissed(true)}
                    cancelLabel={t('pairing.skipToDropzone')}
                  />
                }
              >
                <FirstRunPairingStage
                  serverInfo={serverInfo}
                  officeSecurityEnabled={officeSecurityEnabled}
                  officePin={officePin}
                  onSkipToDropzone={() => setPairingStageDismissed(true)}
                  onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
                  showToast={showToast}
                />
              </Suspense>
            ) : (
              <AirDropRadar
                isConnected={isConnected}
                devices={cleanDevices}
                roomDirectory={roomDirectory}
                myDeviceId={myDeviceId}
                serverInfo={serverInfo}
                lastUploadSummary={lastUploadSummary}
                selectedTargetIds={selectedTargetIds}
                onToggleTargetDevice={(id) =>
                  setSelectedTargetIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
                }
                onClearTargetDevices={() => setSelectedTargetIds([])}
                onMessagePeer={handleMessagePeer}
                onDirectDrop={serverInfo?.directDropSupported ? handleDirectDropPick : undefined}
                onPeerDropFiles={serverInfo?.directDropSupported ? handlePeerDropFiles : undefined}
                offlineDmDeviceIds={offlineDmDeviceIds}
                onUpdateRoomDirectoryEntry={updateRoomDirectoryEntry}
                onRemoveRoomDirectoryEntry={removeRoomDirectoryEntry}
                pendingRoomDirectoryRemovals={pendingRoomDirectoryRemovals}
                peerPreferences={peerPreferences}
                onToggleFavoritePeer={toggleFavoritePeer}
                onRestorePeerPreference={restorePeerPreference}
                onSetPeerNickname={setPeerNickname}
                onOpenQR={remoteDevices.length === 0 ? handleReopenPairingStage : () => setIsQrOpen(true)}
                onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
                onDropFiles={handleGlobalUpload}
                showToast={showToast}
                onOpenCameraSnap={() => setIsCameraSnapOpen(true)}
                compactStage={uiPrefs.compactStage}
                uploadsDisabled={!serverInfo?.isHost && roomSettings.allowUploads === false}
                encryptEnabled={encryptEnabled}
                encryptPassphrase={encryptPassphrase}
                onToggleEncrypt={() => setEncryptEnabled((prev) => !prev)}
                onChangeEncryptPassphrase={setEncryptPassphrase}
                instantSend={instantSend}
                onToggleInstantSend={toggleInstantSend}
                stagedItems={stagedItems}
                onPickText={() => handleOpenStageTextModal('')}
                onPickClipboard={() => void handlePickClipboardForStaging()}
                onEditStagedTextItem={handleEditStagedTextItem}
                onRemoveStagedItem={removeStagedItem}
                onRemoveStagedItems={removeStagedItems}
                onClearStagedItems={clearStagedItems}
                onSendStaged={handleSendStaged}
                isSendingStaged={isSendingStaged}
                isGlobalDragging={isGlobalDragging}
              />
            )}

            {/* Live Bidirectional Clipboard Strip */}
            {(serverInfo?.isHost || roomSettings.allowClipboard !== false) && (
              <div className="ab-card p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="flex items-center justify-between sm:justify-start gap-2.5 shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoClipSync}
                    aria-disabled={Boolean(serverInfo?.isHost && isUpdatingHostClipboardPolicy) || undefined}
                    aria-busy={Boolean(serverInfo?.isHost && isUpdatingHostClipboardPolicy) || undefined}
                    onClick={toggleAutoClipSync}
                    className="apple-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors aria-disabled:opacity-60 aria-disabled:cursor-not-allowed"
                    style={{
                      background: autoClipSync ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
                      borderColor: autoClipSync ? 'rgba(16, 185, 129, 0.3)' : 'var(--border)',
                      color: autoClipSync ? 'var(--success)' : 'var(--text-secondary)',
                    }}
                    title={t('app.liveClipToggleTitle')}
                  >
                    <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${autoClipSync ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
                    <span>{autoClipSync ? t('app.liveClipOn') : t('app.liveClipOff')}</span>
                  </button>
                  {serverInfo?.isHost && (() => {
                    const hostClipboardPrivacyLabel = hostClipboardPolicy.paused
                      ? t('app.hostClipPrivacyPaused')
                      : hostClipboardPolicy.excludePasswords
                        ? t('app.hostClipPrivacyProtected')
                        : t('app.hostClipPrivacyOpen');
                    const hostClipboardPrivacyIconClass = hostClipboardPolicy.paused
                      ? 'text-zinc-500 dark:text-zinc-400'
                      : hostClipboardPolicy.excludePasswords
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400';
                    const hostClipboardPrivacyState = hostClipboardPolicy.paused
                      ? 'paused'
                      : hostClipboardPolicy.excludePasswords
                        ? 'protected'
                        : 'open';
                    return (
                      <button
                        type="button"
                        data-testid="host-clipboard-privacy-indicator"
                        data-privacy-state={hostClipboardPrivacyState}
                        onClick={() => openOfficeSecuritySettings('security')}
                        aria-label={t('app.hostClipPrivacyButtonAria', {
                          status: hostClipboardPrivacyLabel,
                        })}
                        title={t('officeSecurity.hostClipboardTitle')}
                        className="apple-press inline-flex items-center gap-1 min-h-[26px] px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer"
                        style={{
                          background: 'var(--surface-alt)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <ShieldCheck
                          aria-hidden="true"
                          className={`w-3.5 h-3.5 shrink-0 ${hostClipboardPrivacyIconClass}`}
                        />
                        <span className="hidden md:inline">
                          {hostClipboardPrivacyLabel}
                        </span>
                      </button>
                    );
                  })()}
                  {clipboardItems[0] && (
                    <button
                      type="button"
                      onClick={() => handleCopyLatestClip(t('app.copiedLatestClip'))}
                      className="apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium border sm:hidden"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      {copiedLatestClip ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedLatestClip ? t('common.copied') : t('common.copy')}</span>
                    </button>
                  )}
                </div>

                <div className="flex-1 min-w-0 flex items-center gap-2">
                  <input
                    type="text"
                    value={quickPasteDraft}
                    onChange={(e) => setQuickPasteDraft(e.target.value)}
                    onPaste={(e) => {
                      const pastedImages = extractImageFilesFromClipboardData(e.clipboardData);
                      if (pastedImages.length > 0) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopPropagation();
                        void (async () => {
                          let count = 0;
                          for (const img of pastedImages) {
                            const saved = await sendClipboardImage(img, img.name);
                            if (saved) count++;
                          }
                          if (count > 0) {
                            showToast(
                              count === 1
                                ? t('clipboard.imageSyncedOne')
                                : t('clipboard.imageSyncedMany', { count }),
                              'success',
                            );
                          }
                        })();
                        return;
                      }
                      if (handleClipboardFilePaste(e.clipboardData)) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopPropagation();
                        return;
                      }
                      const pasted = e.clipboardData?.getData('text');
                      if (pasted && pasted.trim()) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopPropagation();
                        if (sendClipboard(pasted)) {
                          lastSyncedClipRef.current = pasted;
                          setQuickPasteDraft('');
                        } else {
                          setQuickPasteDraft(pasted);
                        }
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && quickPasteDraft.trim()) {
                        if (sendClipboard(quickPasteDraft)) {
                          lastSyncedClipRef.current = quickPasteDraft;
                          setQuickPasteDraft('');
                        }
                      }
                    }}
                    placeholder={
                      clipboardItems[0]
                        ? (() => {
                            const latestSender = resolveClipboardSenderName(clipboardItems[0], {
                              peerPreferences,
                              roomDirectory,
                            });
                            return clipboardItems[0].kind === 'image'
                              ? t('app.latestImagePlaceholder', {
                                  from: latestSender,
                                  filename: clipboardItems[0].filename || 'clipboard.png',
                                })
                              : t('app.latestClipPlaceholder', {
                                  from: latestSender,
                                  preview: `${clipboardItems[0].text.slice(0, 48)}${clipboardItems[0].text.length > 48 ? '...' : ''}`,
                                });
                          })()
                        : t('app.quickPastePlaceholder')
                    }
                    className="ab-input h-9 text-xs flex-1 min-w-0"
                  />
                  {(serverInfo?.isHost || roomSettings.allowUploads !== false) && (
                    <button
                      type="button"
                      onClick={() => {
                        if (quickPasteDraft.trim()) {
                          const staged = stageTextSnippet(quickPasteDraft);
                          if (staged) {
                            setQuickPasteDraft('');
                            showToast(t('stagingQueue.stagedTextToast'), 'success');
                          }
                        } else {
                          handleOpenStageTextModal('');
                        }
                      }}
                      {...createPrefetchHandlers(LazyStageTextModal.preload)}
                      className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0"
                      title={t('app.stageForPeer')}
                      data-testid="quick-paste-stage-btn"
                    >
                      <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                      <span className="hidden md:inline">{t('app.stageForPeer')}</span>
                    </button>
                  )}
                  {clipboardItems[0] && (
                    <button
                      type="button"
                      onClick={() => handleCopyLatestClip(t('clipboard.copied'))}
                      className="hidden sm:inline-flex ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0"
                      title={t('app.copyLatestClipboardTitle', {
                        from: resolveClipboardSenderName(clipboardItems[0], {
                          peerPreferences,
                          roomDirectory,
                        }),
                      })}
                    >
                      {copiedLatestClip ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedLatestClip ? t('common.copied') : t('common.copy')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            <FileTransfer
              isMac={isMac}
              isWindows={isWindows}
              serverInfo={serverInfo}
              roomSettings={roomSettings}
              onUpdateRoomSettings={updateRoomSettings}
              onUpdateVaultDestination={updateVaultDestination}
              onPickVaultFolder={pickVaultFolder}
              files={vaultFilesList}
              vaultStatus={vaultStatus}
              vaultError={vaultError}
              isRefreshingVault={isRefreshingVault}
              onOptimisticRemove={removeFilesOptimistically}
              onRefreshFiles={refreshVaultFiles}
              onRetryVault={retryVaultFiles}
              transferTimings={transferTimings}
              autoReceiveDrops={autoReceiveDrops}
              onToggleAutoReceiveDrops={toggleAutoReceiveDrops}
              mobileTurboParallel={mobileTurboParallel}
              onToggleMobileTurboParallel={toggleMobileTurboParallel}
              showToast={showToast}
              decryptTarget={decryptTarget}
              onDecryptTargetChange={setDecryptTarget}
              previewFile={previewFile}
              onPreviewFileChange={setPreviewFile}
              pendingFolderToOpen={pendingFolderToOpen}
              onPendingFolderConsumed={handlePendingFolderConsumed}
              defaultFileView={uiPrefs.defaultFileView || 'table'}
              currentDir={currentVaultDir}
              onCurrentDirChange={setCurrentVaultDir}
              onUploadFiles={handleVaultUploadFiles}
            />
          </m.div>
        )}

        {activeTab === 'clipboard' && (
          <m.div
            key="clipboard"
            {...TAB_PANEL_MOTION}
          >
            <Suspense
              fallback={
                <TabLoadingShell
                  title={t('clipboard.title')}
                  onCancel={() => handleTabChange('files')}
                />
              }
            >
              <UniversalClipboard
                items={clipboardItems}
                devices={cleanDevices}
                isConnected={isConnected}
                onSendUrlToDevice={sendUrlToDevice}
                roomDirectory={roomDirectory}
                peerPreferences={peerPreferences}
                onSendClipboard={sendClipboard}
                onSendClipboardImage={sendClipboardImage}
                onPasteFiles={handleClipboardFilePaste}
                onTogglePinClipboardItem={toggleClipboardPin}
                onDeleteClipboardItem={deleteClipboardItem}
                onDeleteClipboardItems={deleteClipboardItems}
                onClearClipboard={serverInfo?.isHost ? clearClipboard : undefined}
                myDeviceId={myDeviceId}
                isMac={isMac}
                isWindows={isWindows}
                hostLabel={getHostLabel(serverInfo)}
                isHost={Boolean(serverInfo?.isHost)}
                serverInfo={serverInfo}
                showToast={showToast}
                initialDraft={sharedClipboardDraft}
                onConsumeDraft={() => setSharedClipboardDraft('')}
              />
            </Suspense>
          </m.div>
        )}

        {hasVisitedChat && (
          <m.div
            key="chat"
            {...TAB_PANEL_MOTION}
            hidden={!isChatActive}
          >
            <Suspense
              fallback={
                <TabLoadingShell
                  title={t('chat.title')}
                  onCancel={() => handleTabChange('files')}
                />
              }
            >
              <PeerChat
                devices={cleanDevices}
                roomDirectory={roomDirectory}
                peerPreferences={peerPreferences}
                myDeviceId={myDeviceId}
                deviceName={deviceName}
                chatMessages={chatMessages}
                outboxMessages={outboxMessages}
                onSendMessage={sendChatMessage}
                onQueueMessage={queueChatMessage}
                onUpdateOutboxMessage={updateOutboxMessage}
                onCancelOutboxMessage={cancelOutboxMessage}
                onRetryOutboxMessage={retryOutboxMessage}
                onUploadChatAttachments={handleUploadChatAttachments}
                onRegisterPasteHandler={registerChatPasteHandler}
                allowUploads={Boolean(serverInfo?.isHost) || roomSettings.allowUploads !== false}
                allowChat={Boolean(serverInfo?.isHost) || roomSettings.allowChat !== false}
                isOfficeLocked={isOfficeLocked}
                isConnected={isConnected}
                onRingDevice={ringDevice}
                onPingMac={pingHost}
                onSendUrlToDevice={sendUrlToDevice}
                onOpenPairing={handleReopenPairingStage}
                onClearChat={serverInfo?.isHost ? clearChat : undefined}
                isHost={Boolean(serverInfo?.isHost)}
                showToast={showToast}
                isMac={isMac}
                isWindows={isWindows}
                serverInfo={serverInfo}
                initialDraft={sharedChatDraft}
                onConsumeDraft={() => setSharedChatDraft('')}
                activeChannelId={activeChatChannelId}
                onSelectChannel={handleSelectChatChannel}
                unreadByChannel={unreadByChannel}
                isActiveTab={isChatActive}
                onDraggingFilesChange={setIsChatDraggingFiles}
                chatDensity={uiPrefs.chatDensity || 'comfortable'}
                showTimestamps={uiPrefs.showChatTimestamps !== false}
                sendWithCtrlEnter={Boolean(uiPrefs.sendWithCtrlEnter)}
                chatBubbleStyle={uiPrefs.chatBubbleStyle || 'soft'}
                showSenderAvatars={uiPrefs.showSenderAvatars !== false}
                showKeyboardHints={uiPrefs.showKeyboardHints !== false}
              />
            </Suspense>
          </m.div>
        )}

        {activeTab === 'tools' && (
          <m.div
            key="tools"
            {...TAB_PANEL_MOTION}
          >
            <Suspense
              fallback={
                <TabLoadingShell
                  title={t('tools.title')}
                  onCancel={() => handleTabChange('files')}
                />
              }
            >
              <DeviceRemoteTools
                isConnected={isConnected}
                devices={cleanDevices}
                roomDirectory={roomDirectory}
                myDeviceId={myDeviceId}
                serverInfo={serverInfo}
                roomSettings={roomSettings}
                mediaState={mediaState}
                mediaControls={mediaControls}
                onSendRemoteInput={sendRemoteInput}
                onUpdateRoomSettings={updateRoomSettings}
                onRingDevice={ringDevice}
                onPingMac={pingMac}
                onSendUrlToDevice={sendUrlToDevice}
                onUpdateRoomDirectoryEntry={updateRoomDirectoryEntry}
                onRemoveRoomDirectoryEntry={removeRoomDirectoryEntry}
                pendingRoomDirectoryRemovals={pendingRoomDirectoryRemovals}
                peerPreferences={peerPreferences}
                onToggleFavoritePeer={toggleFavoritePeer}
                onRestorePeerPreference={restorePeerPreference}
                onSetPeerNickname={setPeerNickname}
                onOpenPairing={handleReopenPairingStage}
                onOpenDiagnostics={() => setIsDiagnosticsOpen(true)}
                showToast={showToast}
              />
            </Suspense>
          </m.div>
        )}
      </main>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={t('nav.mobileLabel')}
        className="md:hidden fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] inset-x-3 z-30 pointer-events-none"
      >
        <div
          className="relative pointer-events-auto w-full max-w-md mx-auto grid grid-cols-4 p-1 rounded-2xl backdrop-blur-md shadow-lg"
          style={{
            background: isDark ? 'rgba(17, 17, 19, 0.94)' : 'rgba(255, 255, 255, 0.95)',
            border: '1px solid var(--border)',
          }}
        >
          <SlidingIndicator
            activeKey={activeTab}
            measureKey={languagePreference}
            className="rounded-xl"
            style={{ background: 'var(--text-primary)' }}
            stiffness={500}
            damping={36}
          />
          {(
            [
              { id: 'files', label: t('nav.transfer'), icon: <M3AirDropIcon className="w-4 h-4" filled={activeTab === 'files'} /> },
              { id: 'clipboard', label: t('nav.clipboard'), icon: <M3ClipboardIcon className="w-4 h-4" filled={activeTab === 'clipboard'} />, badge: clipboardItems.length },
              { id: 'chat', label: t('nav.chat'), icon: <M3ChatIcon className="w-4 h-4" filled={activeTab === 'chat'} />, badge: chatMessages.length },
              { id: 'tools', label: t('nav.tools'), icon: <M3ToolsIcon className="w-4 h-4" filled={activeTab === 'tools'} /> },
            ] as { id: TabType; label: string; icon: React.ReactNode; badge?: number }[]
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleTabChange(tab.id)}
                {...createPrefetchHandlers(() => preloadTab(tab.id))}
                aria-current={active ? 'page' : undefined}
                data-sliding-active={active ? 'true' : undefined}
                className="relative z-10 flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-xl text-xs transition-colors"
                style={{
                  color: active ? (isDark ? '#111113' : '#FFFFFF') : 'var(--text-secondary)',
                  fontWeight: active ? 600 : 500,
                }}
              >
                <span className="relative z-10 flex items-center justify-center">
                  {tab.icon}
                  {tab.badge && tab.badge > 0 ? (
                    <span
                      className={`ms-1 inline-flex items-center justify-center text-[9px] px-1 py-0.5 leading-none rounded-full font-mono tabular-nums ${
                        active ? 'bg-white/20 dark:bg-black/15' : 'bg-black/[0.06] dark:bg-white/[0.08]'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  ) : null}
                </span>
                <span className="relative z-10 font-display text-[10px] leading-tight">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Collapsible Dockable Transfer Queue Tray */}
      {transferJobs.length > 0 && (
        <Suspense
          fallback={
            <div className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] inset-x-3 md:inset-x-auto md:bottom-4 md:end-4 md:w-[25.5rem] max-w-md md:max-w-[calc(100vw-2rem)] mx-auto md:mx-0 z-40 pointer-events-auto">
              <InlineLoadingShell title={t('transferTray.title')} />
            </div>
          }
        >
          <TransferTray
            showToast={showToast}
            autoClearCompletedTransfers={uiPrefs.autoClearCompletedTransfers}
            onUnlockEncryptedDownload={(target) => {
              setActiveTab('files');
              setDecryptTarget({ ...target });
            }}
          />
        </Suspense>
      )}

      {/* Modals */}
      {isQrOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('pairing.modalTitle')}
              onClose={() => setIsQrOpen(false)}
            />
          }
        >
          <DevicePairingQR
            isOpen={isQrOpen}
            onClose={() => setIsQrOpen(false)}
            serverInfo={serverInfo}
            devices={cleanDevices}
            myDeviceId={myDeviceId}
            officeSecurityEnabled={officeSecurityEnabled}
            officePin={officePin}
            onOpenDiagnostics={() => {
              setIsQrOpen(false);
              setIsDiagnosticsOpen(true);
            }}
          />
        </Suspense>
      )}

      {isOfficeLocked && (
        <Suspense fallback={<ModalLoadingShell title={t('officeLock.title')} />}>
          <OfficeLockModal
            isOpen={isOfficeLocked}
            isConnected={isConnected}
            onVerifyPin={verifyAndSetOfficePin}
            onRedeemPairingCode={redeemOfficePairingCode}
            showToast={showToast}
            serverInfo={serverInfo}
          />
        </Suspense>
      )}

      {isOfficeSecurityOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('officeSecurity.title')}
              onClose={() => setIsOfficeSecurityOpen(false)}
            />
          }
        >
          <OfficeSecuritySettingsModal
            isOpen={isOfficeSecurityOpen}
            onClose={() => setIsOfficeSecurityOpen(false)}
            fallbackReturnFocusTarget={getIslandToggle}
            initialTab={officeSecurityInitialTab}
            officeSecurityEnabled={officeSecurityEnabled}
            officePin={officePin}
            serverUrl={serverInfo?.url}
            serverInfo={serverInfo}
            roomSettings={roomSettings}
            onUpdateRoomSettings={updateRoomSettings}
            onUpdateVaultDestination={updateVaultDestination}
            onPickVaultFolder={pickVaultFolder}
            onConfigureSecurity={configureOfficeSecurity}
            onApproveDevice={handleApproveDevice}
            hostClipboardPolicy={hostClipboardPolicy}
            isUpdatingHostClipboardPolicy={isUpdatingHostClipboardPolicy}
            onUpdateHostClipboardPolicy={handleUpdateHostClipboardPolicy}
            onServerStopped={() => markServerStopped()}
            showToast={showToast}
          />
        </Suspense>
      )}

      {serverInfo?.isHost && pendingTransferReviews.length > 0 && (
        <Suspense fallback={<ModalLoadingShell title={t('incomingTransfer.title')} />}>
          <IncomingTransferModal
            key={pendingTransferReviews[0].sessionId}
            session={pendingTransferReviews[0]}
            queueCount={pendingTransferReviews.length}
            canPickFolder={isCapabilitySupported(serverInfo?.capabilities, 'folderPicker')}
            onPickFolder={pickVaultFolder}
            onPreview={previewTransferReview}
            onRespond={respondToTransferReview}
          />
        </Suspense>
      )}

      {shouldMountDirectDrop && (
        <Suspense fallback={<div aria-hidden="true" className="hidden" />}>
          <DirectDropManager
            myDeviceName={deviceName}
            myDeviceId={myDeviceId}
            sendDirectSignal={sendDirectSignal}
            pendingSend={pendingDirectSend}
            onClearPendingSend={handleClearPendingDirectSend}
            composerRequest={directComposerRequest}
            onClearComposerRequest={handleClearDirectComposer}
            onFallbackToVault={handleDirectFallbackToVault}
            consumeQueuedEvents={consumeQueuedDirectEvents}
            showToast={showToast}
          />
        </Suspense>
      )}

      {isCameraSnapOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('camera.title')}
              onClose={() => setIsCameraSnapOpen(false)}
            />
          }
        >
          <CameraRapidSnap
            isOpen={isCameraSnapOpen}
            onClose={() => setIsCameraSnapOpen(false)}
            onSendSnap={handleSendCameraSnap}
            recipientSummary={formatRecipientSummary(
              selectedTargetIds,
              cleanDevices
                .filter((d) => d.id !== myDeviceId)
                .map((d) => ({ id: d.id, name: resolvePeerLabel(d, peerPreferences[d.id]).displayName })),
            )}
            currentVaultDir={currentVaultDir}
            instantSend={instantSend}
            stagedItemCount={stagedItems.length}
            encryptEnabled={encryptEnabled}
            encryptPassphrase={encryptPassphrase}
            httpsSwitchUrl={buildHttpsSwitchUrl(serverInfo?.httpsPort)}
            onToggleEncrypt={() => setEncryptEnabled((prev) => !prev)}
            onChangeEncryptPassphrase={setEncryptPassphrase}
            isOfficeLocked={isOfficeLocked}
            uploadsDisabled={!serverInfo?.isHost && roomSettings.allowUploads === false}
          />
        </Suspense>
      )}

      {isDiagnosticsOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('troubleshooter.title')}
              onClose={() => setIsDiagnosticsOpen(false)}
            />
          }
        >
          <NetworkTroubleshooterModal
            isOpen={isDiagnosticsOpen}
            onClose={() => setIsDiagnosticsOpen(false)}
            fallbackReturnFocusTarget={getIslandToggle}
            isConnected={isConnected}
            connectionState={connectionState}
            lastCloseEvent={lastCloseEvent}
            serverInfo={serverInfo}
            onReconnect={retryConnection}
            showToast={showToast}
          />
        </Suspense>
      )}

      {isRinging && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('tools.ringDevice')}
              onClose={dismissRing}
            />
          }
        >
          <RingingModal
            isOpen={isRinging}
            ringSource={ringSource}
            onDismiss={dismissRing}
          />
        </Suspense>
      )}

      {isCommandOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('commandPalette.title')}
              onClose={() => setIsCommandOpen(false)}
            />
          }
        >
          <CommandPaletteModal
            isOpen={isCommandOpen}
            onClose={() => setIsCommandOpen(false)}
            fallbackReturnFocusTarget={getIslandToggle}
            theme={theme}
            isHost={Boolean(serverInfo?.isHost)}
            files={vaultFilesList}
            mobileDevices={getConnectedMobilePeers(cleanDevices, myDeviceId)}
            roomDirectory={roomDirectory}
            peerPreferences={peerPreferences}
            onNavigate={handleTabChange}
            onToggleTheme={toggleTheme}
            onOpenQR={() => setIsQrOpen(true)}
            onOpenSecurity={() => openOfficeSecuritySettings()}
            onRingDevice={ringDevice}
            onPingMac={pingMac}
            onDownloadFile={(f) => {
              const filename = getVaultDownloadFilename(f);
              enqueueDownload({
                path: f.path,
                filename,
                fileSize: f.size,
                trackingKey: filename,
                mobileTurboParallel,
              });
            }}
            onDecryptFile={(f) => {
              handleTabChange('files');
              setDecryptTarget({
                path: f.path,
                name: f.name,
                size: f.size,
              });
            }}
            onOpenFolder={(f) => {
              handleTabChange('files');
              setPendingFolderToOpen(f);
            }}
            onPreviewFile={(f) => {
              handleTabChange('files');
              setPreviewFile(f);
            }}
          />
        </Suspense>
      )}

      {stageTextModal.isOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={
                stageTextModal.editingItemName
                  ? t('stagingQueue.editTextTitle')
                  : t('stagingQueue.stageTextTitle')
              }
              onClose={() =>
                setStageTextModal((prev) => ({ ...prev, isOpen: false, fallbackHint: null }))
              }
            />
          }
        >
          <StageTextModal
            isOpen={stageTextModal.isOpen}
            initialText={stageTextModal.initialText}
            editingItemName={stageTextModal.editingItemName}
            fallbackHint={stageTextModal.fallbackHint}
            onSubmit={handleSubmitStageTextModal}
            onClose={() =>
              setStageTextModal((prev) => ({ ...prev, isOpen: false, fallbackHint: null }))
            }
          />
        </Suspense>
      )}
      {serverInfo?.isHost && roomSettings?.allowRemoteInput && (
        <Suspense fallback={<InlineLoadingShell title={t('header.perm.remoteInput')} />}>
          <RemoteInputHostBanner
            activity={remoteInputActivity}
            onUpdateRoomSettings={updateRoomSettings}
            globalRevokeHotkeyActive={Boolean(serverInfo.globalRevokeHotkeyActive)}
            isMac={Boolean(serverInfo.isMac)}
          />
        </Suspense>
      )}
    </div>
    </LazyMotion>
    </MotionConfig>
  );
};

export const RoomDashboardApp: React.FC = () => (
  <TransferManagerProvider>
    <ShareLinksProvider>
      <RoomDashboardContent />
    </ShareLinksProvider>
  </TransferManagerProvider>
);

export default RoomDashboardApp;
