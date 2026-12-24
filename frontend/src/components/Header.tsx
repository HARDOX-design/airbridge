import React, { useState, useEffect, useId, useRef } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Check,
  Command,
  ChevronDown,
  Pencil,
  Upload,
  AlertCircle,
  CheckCircle2,
  AlertTriangle,
  Info,
  Volume2,
  Zap,
  Copy,
  Users,
  X,
  Sliders,
  Sparkles,
  UserMinus,
  Minus,
  Plus,
  Lock,
  Activity,
  Plane,
  Pin,
  Star,
  RefreshCw,
  Globe,
} from 'lucide-react';
import type { ConnectedDevice, ConnectionState, ServerInfo, ClipboardItem, RoomSettings, ToastInfo } from '../hooks/useWebSocket';
import {
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerPreference,
} from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { useTabList } from '../hooks/useTabList';
import { hasOpenModal } from '../hooks/useModalFocusTrap';
import {
  M3AirDropIcon,
  M3QrCodeIcon,
  M3SunIcon,
  M3MoonIcon,
  M3ClipboardIcon,
  M3ChatIcon,
  M3ToolsIcon,
  M3ShieldLockIcon,
  M3BatteryPill,
} from './M3Icons';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { CompactButton } from './CompactButton';
import { SlidingIndicator } from './SlidingIndicator';
import { DeviceOsIcon } from './DeviceOsIcon';
import { getHostLabel } from '../utils/deviceOs';
import { ACCENT_PRESETS, type AccentPreset, type TabType, type UiPreferences } from '../utils/uiPreferences';

import { LazyBoundary } from './LazyBoundary';
import { ModalLoadingShell } from './LoadingShells';
import {
  LazyCommandPaletteModal,
  LazyDevicePairingQR,
  LazyHeaderQuickQr,
  LazyNetworkTroubleshooterModal,
  LazyOfficeSecuritySettingsModal,
  LazyOnTheGoModal,
  LazyPeerRenamePopover,
  createPrefetchHandlers,
  preloadTab,
} from '../utils/lazyRegistry';
import { useSuspenseLoadingState } from '../utils/suspenseProgress';

const HeaderQuickQr = LazyHeaderQuickQr.Component;
const PeerRenamePopover = LazyPeerRenamePopover.Component;
export type { AccentPreset, TabType, UiPreferences } from '../utils/uiPreferences';
import {
  copyToClipboard,
  copyImageToClipboard,
  getClipboardImageSrc,
} from '../utils/clipboard';
import { useDisclosure } from '../hooks/useDisclosure';
import { usePairingState } from '../hooks/usePairingState';
import {
  PairingAddressModeToggle,
  PairingProtocolToggle,
  PairingQrFrame,
  PairingTicketRefreshButton,
} from './PairingControls';
import { formatSecondsCompact } from '../utils/formatDuration';
import { useTranslation, LOCALE_METADATA, getLocaleMetadata } from '../i18n';
import { requestDesktopNotificationPermission } from '../utils/desktopNotifications';

interface HeaderProps {
  isConnected: boolean;
  connectionState?: ConnectionState;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  serverInfo: ServerInfo | null;
  deviceName: string;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  roomSettings: RoomSettings;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (patch: Partial<UiPreferences>) => void;
  onUpdateRoomSettings: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onKickDevice?: (deviceId: string) => Promise<boolean>;
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
  theme: 'dark' | 'light';
  activeTab?: TabType;
  onTabChange?: (tab: TabType) => void;
  chatCount?: number;
  clipboardCount?: number;
  latestClipboard?: ClipboardItem | null;
  isTransferring?: boolean;
  transferProgress?: number;
  transferFileName?: string;
  transferSpeedMBs?: number;
  transferElapsedSecs?: number;
  activeToast?: ToastInfo | string | null;
  onToggleTheme: () => void;
  onOpenQR: () => void;
  onOpenOnTheGo: () => void;
  onOpenDiagnostics?: () => void;
  onReconnect?: () => void;
  onOpenSecuritySettings?: () => void;
  onOpenCommandPalette?: () => void;
  onUpdateName: (name: string) => void;
  onRingPhone: () => void;
  onPingMac: () => void;
  onShowToast?: (msg: string, type?: ToastInfo['type']) => void;
}

const ISLAND_TAB_IDS = ['overview', 'room', 'customize'] as const;
type IslandTabId = (typeof ISLAND_TAB_IDS)[number];

export const Header: React.FC<HeaderProps> = ({
  isConnected,
  connectionState,
  devices,
  myDeviceId = '',
  serverInfo,
  deviceName,
  theme,
  officeSecurityEnabled = false,
  officePin = '',
  roomSettings,
  uiPrefs,
  onUpdateUiPrefs,
  onUpdateRoomSettings,
  onKickDevice,
  peerPreferences = {},
  onToggleFavoritePeer,
  onSetPeerNickname,
  activeTab = 'files',
  onTabChange,
  chatCount = 0,
  clipboardCount = 0,
  latestClipboard = null,
  isTransferring = false,
  transferProgress = 0,
  transferFileName,
  transferSpeedMBs,
  transferElapsedSecs,
  activeToast = null,
  onToggleTheme,
  onOpenQR,
  onOpenOnTheGo,
  onOpenDiagnostics,
  onReconnect,
  onOpenSecuritySettings,
  onOpenCommandPalette,
  onUpdateName,
  onRingPhone,
  onPingMac,
  onShowToast,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [islandTab, setIslandTab] = useState<IslandTabId>('overview');
  const [isEditingName, setIsEditingName] = useState(false);
  const [renamingPeerId, setRenamingPeerId] = useState<string | null>(null);
  const [tempName, setTempName] = useState(deviceName);
  const [tempRoomName, setTempRoomName] = useState(roomSettings.roomName || 'AirBridge Room');
  const [tempMaxLimit, setTempMaxLimit] = useState<string>(String(roomSettings.maxParticipants || 0));
  const [showIslandQr, setShowIslandQr] = useState(false);
  const [copiedClip, setCopiedClip] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [savingRoom, setSavingRoom] = useState(false);
  const { t, dir, locale } = useTranslation();
  const activeLocaleMeta = getLocaleMetadata(locale);
  const idPrefix = useId();
  const leftToggleRef = useRef<HTMLButtonElement | null>(null);
  const rightToggleRef = useRef<HTMLButtonElement | null>(null);
  const lastToggleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const islandPanelId = `${idPrefix}-island-panel`;
  const islandQrPanelId = `${idPrefix}-island-qr-panel`;
  const {
    toggle: toggleIsland,
    getTriggerProps: getIslandTriggerProps,
    getPanelProps: getIslandPanelProps,
  } = useDisclosure({
    isOpen: isExpanded,
    onOpenChange: setIsExpanded,
    panelId: islandPanelId,
  });
  const {
    getTriggerProps: getIslandQrTriggerProps,
    getPanelProps: getIslandQrPanelProps,
  } = useDisclosure({
    isOpen: showIslandQr,
    onOpenChange: setShowIslandQr,
    panelId: islandQrPanelId,
  });
  const { isLoading: isChunkLoading, label: chunkLoadingLabel } = useSuspenseLoadingState();
  const islandTabs: readonly { id: IslandTabId; label: string; icon: React.ReactNode }[] = [
    { id: 'overview', label: t('header.tab.overview'), icon: <Users className="w-3 h-3 shrink-0" /> },
    { id: 'room', label: t('header.tab.room'), icon: <Sliders className="w-3 h-3 shrink-0" /> },
    { id: 'customize', label: t('header.tab.customize'), icon: <Sparkles className="w-3 h-3 shrink-0" /> },
  ];

  const {
    getTabListProps: getIslandTabListProps,
    getTabProps: getIslandTabProps,
    getTabPanelProps: getIslandTabPanelProps,
  } = useTabList<IslandTabId>({
    tabs: ISLAND_TAB_IDS,
    activeTab: islandTab,
    onChange: setIslandTab,
    labelKey: 'header.islandTabsLabel',
    panelMode: 'per-tab',
  });

  const isDark = theme === 'dark';
  const isHost = Boolean(serverInfo?.isHost);

  const shouldFetchIslandTicket = isExpanded && showIslandQr && officeSecurityEnabled && isHost;
  const {
    loadingTicket: loadingIslandTicket,
    ticketStatus: islandTicketStatus,
    ticketError: islandTicketError,
    autoRefreshCount: islandAutoRefreshCount,
    refreshJoinTicket: refreshIslandTicket,
    setProtocol: setPairingProtocol,
    setAddressMode: setPairingAddressMode,
    hasHttps,
    useHttps,
    hasMdns,
    useMdns,
    hasValidTicket: hasValidIslandTicket,
    baseUrl: rawPairingUrl,
    currentUrl: pairingUrl,
    qrLabel: quickQrLabel,
    ticketButtonLabel: islandTicketLabel,
  } = usePairingState({
    serverInfo,
    enabled: shouldFetchIslandTicket,
    resetKey: officePin,
  });
  const hostLabel = getHostLabel(serverInfo);
  const otherDevices = sortPeersWithFavorites(
    devices.filter((d) => d.id !== myDeviceId),
    peerPreferences
  );
  const totalOnline = Math.max(devices.length, isConnected ? 1 : 0);
  const maxLimit = Number(roomSettings?.maxParticipants) || 0;

  const syncedRoomName = roomSettings.roomName || 'AirBridge Room';
  const syncedMaxLimit = String(roomSettings.maxParticipants || 0);
  const [prevRoomSync, setPrevRoomSync] = useState({ syncedRoomName, syncedMaxLimit });
  if (prevRoomSync.syncedRoomName !== syncedRoomName || prevRoomSync.syncedMaxLimit !== syncedMaxLimit) {
    setPrevRoomSync({ syncedRoomName, syncedMaxLimit });
    setTempRoomName(syncedRoomName);
    setTempMaxLimit(syncedMaxLimit);
  }

  useEffect(() => {
    if (!isExpanded) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasOpenModal()) return;
        setIsExpanded(false);
        setIsEditingName(false);
        const trigger = lastToggleTriggerRef.current ?? rightToggleRef.current ?? leftToggleRef.current;
        trigger?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isExpanded]);

  const handleSaveName = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (tempName.trim()) {
      onUpdateName(tempName.trim());
      setIsEditingName(false);
    }
  };

  const handleApplyRoomLimit = async (nextLimit: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextLimit)));
    setTempMaxLimit(String(clamped));
    setSavingRoom(true);
    try {
      await onUpdateRoomSettings({ maxParticipants: clamped });
    } finally {
      setSavingRoom(false);
    }
  };

  const handleSaveRoomName = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const clean = tempRoomName.trim();
    if (!clean) return;
    setSavingRoom(true);
    try {
      await onUpdateRoomSettings({ roomName: clean });
    } finally {
      setSavingRoom(false);
    }
  };

  const handleCopyLatestClip = async () => {
    if (!latestClipboard) return;
    if (latestClipboard.kind === 'image' && latestClipboard.imageUrl) {
      const res = await copyImageToClipboard(latestClipboard.imageUrl, latestClipboard.imageId, isHost);
      if (res.ok) {
        setCopiedClip(true);
        onShowToast?.('Image copied to clipboard', 'success');
        setTimeout(() => setCopiedClip(false), 1800);
      } else if (res.method === 'unsupported') {
        onShowToast?.('Use Download on HTTP or open HTTPS to copy images', 'warning');
      } else {
        onShowToast?.('Failed to copy image', 'error');
      }
      return;
    }
    if (!latestClipboard.text) return;
    const ok = await copyToClipboard(latestClipboard.text);
    if (ok) {
      setCopiedClip(true);
      onShowToast?.(t('clipboard.copied'), 'success');
      setTimeout(() => setCopiedClip(false), 1800);
    }
  };

  const handleCopyPairingUrl = async () => {
    if (!pairingUrl) return;
    const ok = await copyToClipboard(pairingUrl);
    if (ok) {
      setCopiedUrl(true);
      onShowToast?.(t('pairing.linkCopied'), 'success');
      setTimeout(() => setCopiedUrl(false), 1800);
    }
  };

  const toast: ToastInfo | null =
    typeof activeToast === 'string'
      ? {
          message: activeToast,
          type: /fail|error|denied|reject|timed out|abort|full/i.test(activeToast)
            ? 'error'
            : /success|beamed|synced|uploaded|unlocked|installed|received|copied|saved/i.test(activeToast)
            ? 'success'
            : /warning|incorrect|disconnected|caution|removed/i.test(activeToast)
            ? 'warning'
            : 'info',
        }
      : activeToast;

  const toastIcon = {
    error: <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" aria-hidden="true" />,
    success: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-hidden="true" />,
    warning: <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />,
    info: <Info className="w-3.5 h-3.5 text-sky-500 shrink-0" aria-hidden="true" />,
  };

  const tabs: { id: TabType; label: string; icon: React.ReactNode; badge?: number }[] = [
    { id: 'files', label: t('nav.transfer'), icon: <M3AirDropIcon className="w-3.5 h-3.5" filled={activeTab === 'files'} /> },
    {
      id: 'clipboard',
      label: t('nav.clipboard'),
      icon: <M3ClipboardIcon className="w-3.5 h-3.5" filled={activeTab === 'clipboard'} />,
      badge: clipboardCount,
    },
    { id: 'chat', label: t('nav.chat'), icon: <M3ChatIcon className="w-3.5 h-3.5" filled={activeTab === 'chat'} />, badge: chatCount },
    { id: 'tools', label: t('nav.tools'), icon: <M3ToolsIcon className="w-3.5 h-3.5" filled={activeTab === 'tools'} /> },
  ];

  const hasLiveActivity = isTransferring || (!!toast && !isExpanded);
  const brandTitle =
    roomSettings?.roomName && roomSettings.roomName !== 'AirBridge Room' ? roomSettings.roomName : t('header.brand');

  const effectiveConnectionState: ConnectionState = connectionState ?? (isConnected ? 'connected' : 'offline');
  const statusText = !isConnected
    ? effectiveConnectionState === 'reconnecting'
      ? t('common.reconnecting')
      : effectiveConnectionState === 'restarting'
      ? t('networkSettings.restarting')
      : effectiveConnectionState === 'server_stopped'
      ? t('common.stopped')
      : effectiveConnectionState === 'kicked'
      ? t('common.disconnected')
      : effectiveConnectionState === 'room_full'
      ? t('app.roomFullTitle')
      : t('common.offline')
    : maxLimit > 0
    ? `${totalOnline}/${maxLimit}`
    : otherDevices.length > 0
    ? `${totalOnline}`
    : t('common.online');

  // Theme-adaptive Dynamic Island tokens (Light surface in Light Mode, Obsidian in Dark Mode)
  const islandText = isDark ? 'text-white' : 'text-[#111827]';
  const islandMuted = isDark ? 'text-zinc-400' : 'text-gray-600';
  const islandDivider = isDark ? 'bg-white/10' : 'bg-black/10';
  const islandPillActive = isDark ? 'bg-white text-[#0B0B0E]' : 'bg-[#111827] text-white';
  const islandSoftBg = isDark ? 'bg-white/[0.06]' : 'bg-black/[0.04]';
  const islandHoverBg = isDark ? 'hover:bg-white/[0.12]' : 'hover:bg-black/[0.08]';
  const islandBorder = isDark ? 'border-white/[0.08]' : 'border-black/[0.08]';
  const islandCard = isDark ? 'bg-white/[0.04] border-white/[0.07]' : 'bg-black/[0.025] border-black/[0.07]';
  const islandInput = isDark
    ? 'bg-white/[0.07] border-white/10 text-white placeholder-zinc-500 focus-visible:border-[var(--focus-ring)]'
    : 'bg-white border-black/10 text-[#111827] placeholder-gray-400 focus-visible:border-[var(--focus-ring)]';

  return (
    <>
      <AnimatePresence>
        {isExpanded && (
          <m.div
            key="island-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => {
              setIsExpanded(false);
              setIsEditingName(false);
            }}
            className="fixed inset-0 z-30 bg-black/20 backdrop-blur-[3px]"
          />
        )}
      </AnimatePresence>

      {/* Floating Dynamic Island (Theme-Adaptive: Light in Light Mode, Obsidian in Dark Mode) */}
      <header className="fixed top-3 inset-x-0 z-40 flex justify-center pointer-events-none px-3 sm:px-4">
        <m.div
          initial={false}
          animate={{
            borderRadius: isExpanded ? 26 : 21,
            boxShadow: isExpanded
              ? isDark
                ? '0 24px 60px -12px rgba(0, 0, 0, 0.55)'
                : '0 24px 55px -12px rgba(15, 23, 42, 0.18)'
              : isDark
              ? '0 10px 28px -8px rgba(0, 0, 0, 0.4)'
              : '0 10px 28px -8px rgba(15, 23, 42, 0.12)',
          }}
          transition={{ type: 'spring', stiffness: 460, damping: 34, mass: 0.8 }}
          className={`relative pointer-events-auto overflow-hidden select-none border ${islandText} ${
            isExpanded
              ? 'w-full max-w-[680px]'
              : 'w-auto md:w-[680px] max-w-[calc(100vw-24px)]'
          }`}
          style={{
            background: isDark ? 'rgba(22, 22, 27, 0.97)' : 'rgba(255, 255, 255, 0.97)',
            borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.1)',
            willChange: 'transform, border-radius',
          }}
        >
          {/* ─── Compact Dynamic Island Capsule Row ─── */}
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 sm:px-2.5">
            {/* Left: Brand / Room Identity + Live Occupancy Pill */}
            <button
              ref={leftToggleRef}
              {...getIslandTriggerProps()}
              onClick={() => {
                lastToggleTriggerRef.current = leftToggleRef.current;
                toggleIsland();
              }}
              className={`apple-press flex items-center gap-2 pe-1.5 py-0.5 rounded-full transition-colors shrink-0 min-w-0 ${islandHoverBg}`}
              title={isExpanded ? t('header.collapseIsland') : t('header.expandIsland')}
            >
              <span className={`w-6 h-6 sm:w-7 sm:h-7 rounded-full flex items-center justify-center shrink-0 ${islandPillActive}`}>
                <AirBridgeEmblem className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />
              </span>
              <span className="font-display font-bold text-xs tracking-tight truncate max-w-[88px] sm:max-w-[130px]">
                {brandTitle}
              </span>
              <span className={`flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0 ${islandSoftBg}`}>
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    !isConnected
                      ? effectiveConnectionState === 'reconnecting' || effectiveConnectionState === 'restarting'
                        ? 'bg-amber-400 animate-pulse'
                        : 'bg-rose-500'
                      : maxLimit > 0 && totalOnline >= maxLimit
                      ? 'bg-amber-400'
                      : 'bg-emerald-500'
                  }`}
                />
                <span
                  className="font-semibold"
                  style={{
                    color: isConnected
                      ? 'var(--status-success-text)'
                      : effectiveConnectionState === 'reconnecting' || effectiveConnectionState === 'restarting'
                      ? 'var(--status-warning-text)'
                      : 'var(--status-danger-text)',
                  }}
                >
                  {statusText}
                </span>
              </span>
            </button>

            {/* Center: Desktop Navigation Pills */}
            {onTabChange && (
              <>
                <span className={`hidden md:block w-px h-4 shrink-0 ${islandDivider}`} />
                <nav aria-label={t('nav.primaryLabel')} className="relative hidden md:flex items-center gap-0.5 shrink-0">
                  <SlidingIndicator
                    activeKey={activeTab || ''}
                    measureKey={`${locale}-${dir}`}
                    className={`rounded-full ${isDark ? 'bg-white' : 'bg-[#111827]'}`}
                    stiffness={500}
                    damping={36}
                  />
                  {tabs.map((tab) => {
                    const active = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => onTabChange(tab.id)}
                        {...createPrefetchHandlers(() => preloadTab(tab.id))}
                        aria-current={active ? 'page' : undefined}
                        data-sliding-active={active ? 'true' : undefined}
                        className={`relative z-10 flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] transition-colors shrink-0 ${
                          active
                            ? isDark
                              ? 'text-[#0B0B0E] font-semibold'
                              : 'text-white font-semibold'
                            : `${islandMuted} font-medium`
                        }`}
                      >
                        <span className="relative z-10 flex items-center gap-1.5">
                          {tab.icon}
                          <span>{tab.label}</span>
                          {tab.badge && tab.badge > 0 ? (
                            <span
                              className={`inline-flex items-center justify-center text-[9px] px-1.5 py-0.5 leading-none rounded-full font-mono tabular-nums ${
                                active
                                  ? isDark
                                    ? 'bg-black/10 text-[#0B0B0E]'
                                    : 'bg-white/20 text-white'
                                  : isDark
                                  ? 'bg-white/10 text-zinc-300'
                                  : 'bg-black/[0.06] text-gray-600'
                              }`}
                            >
                              {tab.badge}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </nav>
                <span className={`hidden md:block w-px h-4 shrink-0 ${islandDivider}`} />
              </>
            )}

            {/* Right: Diagnostics + Security + Pair + Expand Dynamic Island */}
            <div className="flex items-center gap-1.5 shrink-0">
              {onOpenDiagnostics && !isConnected && (
                <button
                  type="button"
                  onClick={onOpenDiagnostics}
                  {...createPrefetchHandlers(LazyNetworkTroubleshooterModal.preload)}
                  className="apple-press w-7 h-7 rounded-full flex items-center justify-center border shrink-0"
                  style={{
                    background: 'rgba(245, 158, 11, 0.12)',
                    borderColor: 'rgba(245, 158, 11, 0.3)',
                    color: 'var(--status-warning-text)',
                  }}
                  aria-label={t('header.diagnosticsTitle')}
                  title={t('header.diagnosticsTitle')}
                >
                  <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}

              {onOpenSecuritySettings && officeSecurityEnabled && (
                <button
                  type="button"
                  onClick={onOpenSecuritySettings}
                  {...createPrefetchHandlers(LazyOfficeSecuritySettingsModal.preload)}
                  className="apple-press w-7 h-7 rounded-full bg-emerald-500/15 text-emerald-500 flex items-center justify-center border border-emerald-500/25 shrink-0"
                  aria-label={t('pairing.roomPin', { pin: officePin })}
                  title={t('pairing.roomPin', { pin: officePin })}
                >
                  <M3ShieldLockIcon className="w-3.5 h-3.5" filled />
                </button>
              )}

              <button
                type="button"
                onClick={onOpenQR}
                {...createPrefetchHandlers(LazyDevicePairingQR.preload)}
                className={`apple-press inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[11px] font-semibold shrink-0 ${islandPillActive}`}
                title={t('header.pairTitle')}
              >
                <M3QrCodeIcon className="w-3 h-3" />
                <span>{t('header.pair')}</span>
              </button>

              <button
                ref={rightToggleRef}
                {...getIslandTriggerProps()}
                onClick={() => {
                  lastToggleTriggerRef.current = rightToggleRef.current;
                  toggleIsland();
                }}
                className={`apple-press w-7 h-7 rounded-full flex items-center justify-center transition-colors shrink-0 ${islandSoftBg} ${islandHoverBg} ${islandMuted}`}
                aria-label={isExpanded ? t('header.collapseIsland') : t('header.expandIsland')}
                title={isExpanded ? t('header.collapseIsland') : t('header.expandIsland')}
              >
                <m.div animate={{ rotate: isExpanded ? 180 : 0 }} transition={{ duration: 0.18 }}>
                  <ChevronDown className="w-3.5 h-3.5" />
                </m.div>
              </button>
            </div>
          </div>

          {/* ─── Live Activity Strip ─── */}
          <AnimatePresence initial={false}>
            {hasLiveActivity && (
              <m.div
                key="island-live-activity"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.18 }}
                className={`overflow-hidden border-t ${islandBorder}`}
              >
                {isTransferring ? (
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(Math.min(100, Math.max(0, transferProgress)))}
                    aria-valuetext={`${Math.round(transferProgress)}%${transferFileName ? `: ${transferFileName}` : ''}${transferSpeedMBs !== undefined && transferSpeedMBs > 0 ? `, ${transferSpeedMBs} MB/s` : ''}`}
                    aria-label={transferFileName ? t('liveAnnouncer.uploading', { target: transferFileName }) : t('header.fileUploadProgressAria')}
                    className="px-4 py-2 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2.5 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="relative w-4 h-4 flex items-center justify-center shrink-0">
                          <svg className="w-4 h-4 -rotate-90" aria-hidden="true">
                            <circle
                              cx="8"
                              cy="8"
                              r="6"
                              stroke={isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.12)'}
                              strokeWidth="2"
                              fill="none"
                            />
                            <circle
                              cx="8"
                              cy="8"
                              r="6"
                              stroke="var(--accent)"
                              strokeWidth="2"
                              fill="none"
                              strokeDasharray={37.7}
                              strokeDashoffset={37.7 - (37.7 * transferProgress) / 100}
                              strokeLinecap="round"
                            />
                          </svg>
                          <Upload className="w-2 h-2 absolute" aria-hidden="true" />
                        </div>
                        <span className="font-medium truncate max-w-[180px] sm:max-w-[300px]">
                          {transferFileName || 'Sending files...'}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 font-mono text-[11px] shrink-0 tabular-nums">
                        {transferElapsedSecs !== undefined && transferElapsedSecs > 0 && (
                          <span className={islandMuted}>{formatSecondsCompact(transferElapsedSecs)}</span>
                        )}
                        {transferSpeedMBs !== undefined && transferSpeedMBs > 0 && (
                          <span style={{ color: 'var(--status-success-text)' }}>{transferSpeedMBs} MB/s</span>
                        )}
                        <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                          {transferProgress}%
                        </span>
                      </div>
                    </div>
                  </div>
                ) : toast ? (
                  <div className="px-4 py-2 flex items-center justify-center gap-2.5 text-xs">
                    {toastIcon[toast.type]}
                    <span className="font-medium truncate">{toast.message}</span>
                    {toast.actionLabel && toast.onAction && (
                      <CompactButton
                        variant="pill"
                        insetFocus
                        onClick={toast.onAction}
                        className={`apple-press shrink-0 text-[11px] font-semibold transition-opacity hover:opacity-90 ${islandPillActive}`}
                      >
                        {toast.actionLabel}
                      </CompactButton>
                    )}
                  </div>
                ) : null}
              </m.div>
            )}
          </AnimatePresence>

          {/* ─── Expanded Dynamic Island Panel ─── */}
          <AnimatePresence initial={false}>
            {isExpanded && (
              <m.div
                {...getIslandPanelProps()}
                key="island-expanded-panel"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{
                  height: { duration: 0.22, ease: [0.16, 1, 0.3, 1] },
                  opacity: { duration: 0.16, ease: 'easeOut' },
                }}
                className={`overflow-hidden border-t ${islandBorder}`}
              >
                <div className="p-4 space-y-4">
                  {/* Dynamic Island Sub-Tabs */}
                  <div className="flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
                    <div
                      {...getIslandTabListProps()}
                      className={`relative flex items-center gap-0.5 sm:gap-1 p-0.5 rounded-full border overflow-x-auto scrollbar-none max-w-full ${islandSoftBg} ${islandBorder}`}
                    >
                      <SlidingIndicator
                        activeKey={islandTab}
                        measureKey={`${isExpanded}-${locale}-${dir}`}
                        className={`rounded-full ${isDark ? 'bg-white' : 'bg-[#111827]'}`}
                        stiffness={520}
                        damping={36}
                      />
                      {islandTabs.map((tab) => {
                        const active = islandTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            {...getIslandTabProps(tab.id)}
                            data-sliding-active={active ? 'true' : undefined}
                            className={`ab-focus-inset relative z-10 flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full text-[11px] font-medium transition-colors shrink-0 ${
                              active
                                ? isDark
                                  ? 'text-[#0B0B0E] font-semibold'
                                  : 'text-white font-semibold'
                                : islandMuted
                            }`}
                          >
                            <span className="relative z-10 flex items-center gap-1.5">
                              {tab.icon}
                              <span>{tab.label}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {onOpenCommandPalette && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsExpanded(false);
                            onOpenCommandPalette();
                          }}
                          {...createPrefetchHandlers(LazyCommandPaletteModal.preload)}
                          className={`apple-press hidden sm:inline-flex h-7 px-2.5 rounded-full text-[10px] font-mono items-center gap-1 ${islandSoftBg} ${islandHoverBg}`}
                          title={t('header.commandPaletteTitle')}
                        >
                          <Command className="w-3 h-3" />
                          <span>K</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={onToggleTheme}
                        className={`apple-press w-7 h-7 rounded-full flex items-center justify-center ${islandSoftBg} ${islandHoverBg}`}
                        title={t('commandPalette.toggleTheme')}
                        aria-label={t('commandPalette.toggleTheme')}
                      >
                        {isDark ? (
                          <M3SunIcon className="w-3.5 h-3.5 text-amber-400" />
                        ) : (
                          <M3MoonIcon className="w-3.5 h-3.5 text-[#111827]" />
                        )}
                      </button>
                    </div>
                  </div>

                  {/* TAB 1: OVERVIEW */}
                  {islandTab === 'overview' && (
                    <m.div
                      {...getIslandTabPanelProps('overview')}
                      key="island-tab-overview"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.14, ease: 'easeOut' }}
                      className="space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          {isEditingName ? (
                            <form onSubmit={handleSaveName} className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={tempName}
                                onChange={(e) => setTempName(e.target.value)}
                                className={`border rounded-lg px-2.5 py-1 text-xs w-36 ${islandInput}`}
                                autoFocus
                              />
                              <button type="submit" className={`p-1.5 rounded-lg ${islandPillActive}`} title={t('common.save')} aria-label={t('common.save')}>
                                <Check className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setIsEditingName(false)}
                                className={`p-1.5 rounded-lg ${islandSoftBg} ${islandMuted}`}
                                title={t('common.cancel')}
                                aria-label={t('common.cancel')}
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </form>
                          ) : (
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-display text-sm font-bold truncate">{deviceName}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setTempName(deviceName);
                                  setIsEditingName(true);
                                }}
                                className={`min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded-md transition-colors ${islandMuted} ${islandHoverBg}`}
                                title={t('header.editDeviceName')}
                                aria-label={t('header.editDeviceName')}
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              {isHost && (
                                <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded uppercase ${islandSoftBg} ${islandMuted}`}>
                                  {t('common.host')}
                                </span>
                              )}
                            </div>
                          )}
                          <p className={`text-[11px] font-mono truncate mt-0.5 ${islandMuted}`}>
                            {serverInfo?.primaryIp ? `${serverInfo.primaryIp}:${serverInfo.port}` : t('common.online')}
                            {maxLimit > 0 ? ` · ${totalOnline}/${maxLimit}` : ` · ${t('header.peersOnline', { count: totalOnline })}`}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          {!isConnected && onReconnect && (
                            <button
                              type="button"
                              onClick={() => {
                                setIsExpanded(false);
                                onReconnect();
                              }}
                              className={`apple-press h-8 px-3 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 ${islandPillActive}`}
                            >
                              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>{effectiveConnectionState === 'kicked' ? t('app.rejoin') : t('troubleshooter.reconnect')}</span>
                            </button>
                          )}

                          {onOpenDiagnostics && (
                            <button
                              type="button"
                              onClick={() => {
                                setIsExpanded(false);
                                onOpenDiagnostics();
                              }}
                              {...createPrefetchHandlers(LazyNetworkTroubleshooterModal.preload)}
                              className={`apple-press h-8 px-3 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 border transition-colors ${islandSoftBg} ${islandHoverBg} ${islandBorder}`}
                            >
                              <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>{t('header.diagnostics')}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setIsExpanded(false);
                              onOpenOnTheGo();
                            }}
                            {...createPrefetchHandlers(LazyOnTheGoModal.preload)}
                            className={`apple-press h-8 px-3 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 border transition-colors ${islandSoftBg} ${islandHoverBg} ${islandBorder}`}
                          >
                            <Plane className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{t('header.onTheGo')}</span>
                          </button>

                          {onOpenSecuritySettings && (
                            <button
                              type="button"
                              onClick={() => {
                                setIsExpanded(false);
                                onOpenSecuritySettings();
                              }}
                              {...createPrefetchHandlers(LazyOfficeSecuritySettingsModal.preload)}
                              className={`apple-press h-8 px-3 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                                officeSecurityEnabled
                                  ? 'bg-emerald-500/15 border-emerald-500/30'
                                  : `${islandSoftBg} ${islandHoverBg} ${islandBorder}`
                              }`}
                              style={officeSecurityEnabled ? { color: 'var(--status-success-text)' } : undefined}
                            >
                              <M3ShieldLockIcon className="w-3.5 h-3.5" filled={officeSecurityEnabled} />
                              <span className="font-mono">{officeSecurityEnabled ? `PIN ${officePin}` : t('header.security')}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Peers & Hardware */}
                      <div className={`rounded-2xl border p-3 space-y-2.5 ${islandCard}`}>
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className={`text-[10px] font-mono uppercase tracking-wider flex items-center gap-1.5 ${islandMuted}`}>
                            <Users className="w-3 h-3 text-sky-500 shrink-0" />
                            <span>
                              {otherDevices.length > 0 ? `${t('header.connectedDevices')} (${otherDevices.length})` : t('header.connectedDevices')}
                            </span>
                          </span>

                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                onRingPhone();
                                onShowToast?.(t('tools.findPhone'), 'info');
                              }}
                              className={`apple-press h-7 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 ${islandSoftBg} ${islandHoverBg}`}
                              style={{ color: 'var(--status-success-text)' }}
                            >
                              <Volume2 className="w-3 h-3 shrink-0" />
                              <span>{t('tools.ringDevice')}</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                onPingMac();
                                onShowToast?.(`${t('tools.pingHost')} (${hostLabel})`, 'info');
                              }}
                              className={`apple-press h-7 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 ${islandSoftBg} ${islandHoverBg}`}
                              style={{ color: 'var(--accent)' }}
                            >
                              <Zap className="w-3 h-3 shrink-0" />
                              <span>{t('tools.pingHost')}</span>
                            </button>
                          </div>
                        </div>

                        {otherDevices.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-56 overflow-y-auto pe-0.5 items-start">
                            {otherDevices.map((dev) => {
                              const pref = peerPreferences[dev.id];
                              const isFavorite = Boolean(pref?.isFavorite);
                              const resolved = resolvePeerLabel(dev, pref);
                              const resolvedName = resolved.displayName;
                              const hasAlias = resolved.isOverridden;
                              const isRenaming = renamingPeerId === dev.id;
                              return (
                                <div key={dev.id} className="flex flex-col">
                                  <div
                                    className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border ${islandCard}`}
                                    style={
                                      isFavorite
                                        ? { borderColor: 'rgba(245, 158, 11, 0.45)' }
                                        : undefined
                                    }
                                  >
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      {onToggleFavoritePeer && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void onToggleFavoritePeer({
                                              deviceId: dev.id,
                                              name: dev.name,
                                              os: dev.os,
                                              lastSeenAt: Date.now(),
                                            })
                                          }
                                          aria-pressed={isFavorite}
                                          title={
                                            isFavorite
                                              ? t('peerPrefs.unfavoritePeerAria', { name: resolvedName })
                                              : t('peerPrefs.favoritePeerAria', { name: resolvedName })
                                          }
                                          aria-label={
                                            isFavorite
                                              ? t('peerPrefs.unfavoritePeerAria', { name: resolvedName })
                                              : t('peerPrefs.favoritePeerAria', { name: resolvedName })
                                          }
                                          className={`min-w-7 min-h-7 w-7 h-7 inline-flex items-center justify-center shrink-0 rounded-md transition-colors ${islandHoverBg} ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                          style={{
                                            color: isFavorite ? 'var(--status-warning-text)' : undefined,
                                          }}
                                        >
                                          <Star
                                            className={`w-3.5 h-3.5 ${!isFavorite ? islandMuted : ''}`}
                                            fill={isFavorite ? 'currentColor' : 'none'}
                                            aria-hidden="true"
                                          />
                                        </button>
                                      )}
                                      <DeviceOsIcon os={dev.os} className="w-4 h-4 shrink-0" active />
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-1 min-w-0">
                                          <p className="text-xs font-semibold truncate">{resolvedName}</p>
                                          {dev.isPinned && (
                                            <span
                                              className="inline-flex items-center shrink-0"
                                              style={{ color: 'var(--status-warning-text)' }}
                                              title={t('roomDirectory.pinnedBadge')}
                                            >
                                              <Pin className="w-3 h-3" fill="currentColor" aria-hidden="true" />
                                              <span className="sr-only">{t('roomDirectory.pinnedBadge')}</span>
                                            </span>
                                          )}
                                        </div>
                                        <p className={`text-[10px] font-mono truncate ${islandMuted}`}>
                                          {hasAlias ? `${resolved.rawName} · ${dev.os}` : dev.os}
                                        </p>
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                      {dev.battery && <M3BatteryPill level={dev.battery.level} charging={dev.battery.charging} />}
                                      {onSetPeerNickname && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setRenamingPeerId((curr) => (curr === dev.id ? null : dev.id))
                                          }
                                          aria-haspopup="dialog"
                                          title={t('peerPrefs.renamePeerAria', { name: resolvedName })}
                                          aria-label={t('peerPrefs.renamePeerAria', { name: resolvedName })}
                                          className={`min-w-7 min-h-7 w-7 h-7 inline-flex items-center justify-center shrink-0 rounded-md transition-colors ${islandMuted} ${islandHoverBg} ${INTERACTIVE_FOCUS_RING_CLASS}`}
                                        >
                                          <Pencil className="w-3 h-3" aria-hidden="true" />
                                        </button>
                                      )}
                                      {isHost && onKickDevice && (
                                        <button
                                          type="button"
                                          onClick={() => onKickDevice(dev.id)}
                                          className={`min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded-md hover:text-rose-500 hover:bg-rose-500/10 transition-colors ${islandMuted}`}
                                          title={t('header.kickDevice')}
                                          aria-label={t('header.kickDevice')}
                                        >
                                          <UserMinus className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                  {isRenaming && onSetPeerNickname && (
                                    <React.Suspense
                                      fallback={
                                        <ModalLoadingShell
                                          title={t('peerPrefs.renamePeer')}
                                          onClose={() => setRenamingPeerId(null)}
                                        />
                                      }
                                    >
                                      <PeerRenamePopover
                                        rawName={resolved.rawName}
                                        currentNickname={pref?.nickname ?? null}
                                        onSave={async (nextNickname) => {
                                          await onSetPeerNickname(
                                            {
                                              deviceId: dev.id,
                                              name: dev.name,
                                              os: dev.os,
                                              lastSeenAt: Date.now(),
                                            },
                                            nextNickname
                                          );
                                          setRenamingPeerId(null);
                                        }}
                                        onCancel={() => setRenamingPeerId(null)}
                                      />
                                    </React.Suspense>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <p className={`text-xs truncate ${islandMuted}`}>
                              {t('header.openUrl')}{' '}
                              <span dir="ltr" className={`font-mono font-medium inline-block ${islandText}`}>
                                {rawPairingUrl.replace(/^https?:\/\//, '')}
                              </span>
                            </p>
                            <button
                              {...getIslandQrTriggerProps()}
                              {...createPrefetchHandlers(LazyHeaderQuickQr.preload)}
                              className={`apple-press h-7 px-2.5 rounded-full text-[11px] font-medium shrink-0 inline-flex items-center ${islandSoftBg} ${islandHoverBg}`}
                            >
                              {showIslandQr ? t('header.hideQr') : t('header.quickQr')}
                            </button>
                          </div>
                        )}

                        <AnimatePresence>
                          {showIslandQr && (
                            <m.div
                              {...getIslandQrPanelProps()}
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={{ opacity: 0, height: 0 }}
                              transition={{ duration: 0.16 }}
                              className="overflow-hidden"
                            >
                              <div className={`pt-2 border-t flex flex-col sm:flex-row items-center gap-3.5 ${islandBorder}`}>
                                <PairingQrFrame
                                  variant="island"
                                  isPending={shouldFetchIslandTicket && !hasValidIslandTicket}
                                  error={islandTicketError}
                                  onRetry={refreshIslandTicket}
                                  errorTestId="quick-qr-error"
                                  loadingTestId="quick-qr-loading"
                                  autoRefreshCount={islandAutoRefreshCount}
                                  autoRefreshTestId="quick-qr-autorefresh-status"
                                  islandTheme={{
                                    softBg: islandSoftBg,
                                    border: islandBorder,
                                    pillActive: islandPillActive,
                                    muted: islandMuted,
                                  }}
                                >
                                  <LazyBoundary
                                    label="Loading pairing QR code..."
                                    data-testid="quick-qr-lazy-status"
                                    visualFallback={
                                      <div
                                        className="w-[110px] h-[110px] rounded-xl shrink-0 ab-skeleton-pulse"
                                        style={{
                                          background: 'var(--surface-alt)',
                                          border: '1px solid var(--border)',
                                        }}
                                        aria-hidden="true"
                                      />
                                    }
                                  >
                                    <HeaderQuickQr value={pairingUrl} label={quickQrLabel} />
                                  </LazyBoundary>
                                </PairingQrFrame>
                                <div className="w-full space-y-1.5 text-center sm:text-start min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center justify-center sm:justify-between gap-1.5">
                                    <p className="text-xs font-semibold">{t('header.scanToJoinRoom')}</p>
                                    {(hasHttps || hasMdns) && (
                                      <div className="flex flex-wrap items-center justify-center gap-1.5">
                                        {hasHttps && (
                                          <PairingProtocolToggle
                                            useHttps={useHttps}
                                            onSelectProtocol={setPairingProtocol}
                                            ariaLabel={t('header.quickQrProtocol')}
                                            httpsLabel="HTTPS"
                                            variant="island"
                                            islandTheme={{
                                              softBg: islandSoftBg,
                                              border: islandBorder,
                                              pillActive: islandPillActive,
                                              muted: islandMuted,
                                            }}
                                          />
                                        )}
                                        {hasMdns && (
                                          <PairingAddressModeToggle
                                            useMdns={useMdns}
                                            onSelectAddressMode={setPairingAddressMode}
                                            ariaLabel={t('header.quickQrAddressMode')}
                                            variant="island"
                                            islandTheme={{
                                              softBg: islandSoftBg,
                                              border: islandBorder,
                                              pillActive: islandPillActive,
                                              muted: islandMuted,
                                            }}
                                          />
                                        )}
                                      </div>
                                    )}
                                  </div>
                                  {shouldFetchIslandTicket && !hasValidIslandTicket ? (
                                    <p
                                      className={`text-[11px] truncate ${
                                        islandTicketError ? 'text-ab-statusDanger font-medium' : islandMuted
                                      }`}
                                    >
                                      {islandTicketError ? t('pairing.ticketErrorHint') : t('pairing.ticketLoading')}
                                    </p>
                                  ) : (
                                    <p dir="ltr" className="text-[11px] font-mono text-ab-statusInfo truncate text-center sm:text-start">
                                      {pairingUrl}
                                    </p>
                                  )}
                                  {hasHttps && (
                                    <p className={`text-[10px] leading-snug ${islandMuted}`}>
                                      {useHttps
                                        ? t('header.quickQrHttpsHint')
                                        : t('header.quickQrHttpHint')}
                                    </p>
                                  )}
                                  <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5">
                                    <button
                                      type="button"
                                      onClick={handleCopyPairingUrl}
                                      disabled={!pairingUrl}
                                      className={`ab-focus-inset apple-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] disabled:opacity-40 disabled:pointer-events-none ${islandSoftBg} ${islandHoverBg}`}
                                    >
                                      {copiedUrl ? <Check className="w-3 h-3 text-ab-statusSuccess" /> : <Copy className="w-3 h-3" />}
                                      <span>{copiedUrl ? t('common.copied') : t('common.copyLink')}</span>
                                    </button>
                                    {shouldFetchIslandTicket && (
                                      <PairingTicketRefreshButton
                                        loading={loadingIslandTicket}
                                        status={islandTicketStatus}
                                        label={islandTicketLabel}
                                        onRefresh={refreshIslandTicket}
                                        testId="quick-qr-ticket-refresh"
                                        variant="island"
                                      />
                                    )}
                                  </div>
                                </div>
                              </div>
                            </m.div>
                          )}
                        </AnimatePresence>
                      </div>

                      {/* Latest Clipboard */}
                      {latestClipboard && (
                        <div className={`flex items-center justify-between gap-3 px-3 py-2 rounded-xl border ${islandCard}`}>
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            {latestClipboard.kind === 'image' && latestClipboard.imageUrl ? (
                              <>
                                <img
                                  src={getClipboardImageSrc(latestClipboard.imageUrl)}
                                  alt={latestClipboard.filename || 'Clipboard image'}
                                  className="w-7 h-7 rounded-md object-cover border border-black/10 dark:border-white/10 shrink-0"
                                />
                                <span className="text-xs font-mono truncate">
                                  Image: {latestClipboard.filename || 'clipboard.png'}
                                </span>
                              </>
                            ) : (
                              <>
                                <M3ClipboardIcon className="w-3.5 h-3.5 text-emerald-500 shrink-0" filled />
                                <span className="text-xs font-mono truncate">{latestClipboard.text}</span>
                              </>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={handleCopyLatestClip}
                            className={`apple-press h-7 px-2.5 rounded-full text-[11px] font-semibold shrink-0 inline-flex items-center gap-1 ${islandPillActive}`}
                          >
                            {copiedClip ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedClip ? t('common.copied') : t('common.copy')}</span>
                          </button>
                        </div>
                      )}
                    </m.div>
                  )}

                  {/* TAB 2: ROOM & LIMIT */}
                  {islandTab === 'room' && (
                    <m.div
                      {...getIslandTabPanelProps('room')}
                      key="island-tab-room"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.14, ease: 'easeOut' }}
                      className="space-y-3"
                    >
                      <div className={`rounded-2xl border p-3.5 space-y-3 ${islandCard}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-[10px] font-mono uppercase tracking-wider ${islandMuted}`}>
                            {t('header.roomName')}
                          </span>
                          <span
                            className="text-[11px] font-mono font-semibold tabular-nums"
                            style={{ color: 'var(--status-success-text)' }}
                          >
                            {maxLimit > 0 ? `${totalOnline} / ${maxLimit}` : `${totalOnline} · ${t('common.unlimited')}`}
                          </span>
                        </div>

                        <div
                          className={`w-full h-1.5 rounded-full overflow-hidden transition-opacity duration-150 ${
                            maxLimit > 0 ? `${islandSoftBg} opacity-100` : 'opacity-0'
                          }`}
                          aria-hidden={maxLimit <= 0}
                        >
                          <m.div
                            className="h-full rounded-full"
                            animate={{
                              width: maxLimit > 0 ? `${Math.min(100, Math.round((totalOnline / maxLimit) * 100))}%` : '0%',
                              backgroundColor: totalOnline >= maxLimit && maxLimit > 0 ? '#F59E0B' : 'var(--accent)',
                            }}
                            transition={{ type: 'spring', stiffness: 320, damping: 30 }}
                          />
                        </div>

                        {isHost ? (
                          <>
                            <form onSubmit={handleSaveRoomName} className="flex items-center gap-2">
                              <input
                                type="text"
                                value={tempRoomName}
                                onChange={(e) => setTempRoomName(e.target.value)}
                                maxLength={40}
                                placeholder={t('header.roomNamePlaceholder')}
                                className={`flex-1 border rounded-xl px-3 h-8 text-xs ${islandInput}`}
                              />
                              <button
                                type="submit"
                                disabled={savingRoom || !tempRoomName.trim()}
                                className={`apple-press h-8 px-3 rounded-xl text-xs font-semibold disabled:opacity-40 shrink-0 ${islandPillActive}`}
                              >
                                {t('common.save')}
                              </button>
                            </form>

                            <div className="pt-1 space-y-2.5">
                              <div className="flex items-center justify-between gap-3">
                                <span className={`text-xs font-medium ${islandMuted}`}>{t('header.peopleLimit')}</span>
                                <div className={`inline-flex items-center p-0.5 rounded-xl border ${islandSoftBg} ${islandBorder}`}>
                                  <m.button
                                    type="button"
                                    whileTap={{ scale: 0.86 }}
                                    transition={{ type: 'spring', stiffness: 600, damping: 25 }}
                                    disabled={savingRoom || maxLimit <= 0}
                                    onClick={() => handleApplyRoomLimit(Math.max(0, maxLimit - 1))}
                                    className={`w-7 h-7 rounded-lg flex items-center justify-center disabled:opacity-30 transition-colors ${islandHoverBg}`}
                                    aria-label={t('header.decreaseLimitAria')}
                                  >
                                    <Minus className="w-3.5 h-3.5" />
                                  </m.button>

                                  <m.div
                                    key={tempMaxLimit}
                                    initial={{ scale: 0.92, opacity: 0.7 }}
                                    animate={{ scale: 1, opacity: 1 }}
                                    transition={{ type: 'spring', stiffness: 500, damping: 28 }}
                                    className="flex items-center justify-center"
                                  >
                                    <input
                                      type="number"
                                      min={0}
                                      max={100}
                                      value={tempMaxLimit}
                                      onChange={(e) => setTempMaxLimit(e.target.value)}
                                      onBlur={() => {
                                        const n = parseInt(tempMaxLimit, 10);
                                        if (!isNaN(n) && n !== maxLimit) handleApplyRoomLimit(n);
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          const n = parseInt(tempMaxLimit, 10);
                                          if (!isNaN(n)) handleApplyRoomLimit(n);
                                        }
                                      }}
                                      className="ab-focus-inset w-12 h-7 text-center bg-transparent rounded-md text-xs font-mono font-semibold tabular-nums p-0"
                                      aria-label={t('header.roomPeopleLimitAria')}
                                    />
                                  </m.div>

                                  <m.button
                                    type="button"
                                    whileTap={{ scale: 0.86 }}
                                    transition={{ type: 'spring', stiffness: 600, damping: 25 }}
                                    disabled={savingRoom || maxLimit >= 100}
                                    onClick={() => handleApplyRoomLimit(maxLimit + 1)}
                                    className={`w-7 h-7 rounded-lg flex items-center justify-center disabled:opacity-30 transition-colors ${islandHoverBg}`}
                                    aria-label={t('header.increaseLimitAria')}
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                  </m.button>
                                </div>
                              </div>

                              <div className={`relative flex flex-wrap items-center gap-1 p-0.5 rounded-full border w-fit ${islandSoftBg} ${islandBorder}`}>
                                <SlidingIndicator
                                  activeKey={maxLimit}
                                  measureKey={`${isExpanded}-${islandTab}-${locale}-${dir}`}
                                  className={`rounded-full ${isDark ? 'bg-white' : 'bg-[#111827]'}`}
                                  stiffness={520}
                                  damping={36}
                                />
                                {[
                                  { label: t('common.unlimited'), val: 0 },
                                  { label: '2', val: 2 },
                                  { label: '5', val: 5 },
                                  { label: '10', val: 10 },
                                  { label: '20', val: 20 },
                                ].map((preset) => {
                                  const active = maxLimit === preset.val;
                                  return (
                                    <button
                                      key={preset.val}
                                      type="button"
                                      disabled={savingRoom}
                                      onClick={() => handleApplyRoomLimit(preset.val)}
                                      data-sliding-active={active ? 'true' : undefined}
                                      className={`relative z-10 px-2.5 py-1 rounded-full text-[11px] font-mono transition-colors ${
                                        active
                                          ? isDark
                                            ? 'text-[#0B0B0E] font-semibold'
                                            : 'text-white font-semibold'
                                          : islandMuted
                                      }`}
                                    >
                                      <span className="relative z-10">{preset.label}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          </>
                        ) : (
                          <div className={`flex items-center gap-2 text-xs ${islandMuted}`}>
                            <Lock className="w-3.5 h-3.5 shrink-0" />
                            <span>{t('header.hostOnly')}</span>
                          </div>
                        )}
                      </div>

                      {/* Room Permissions with pure GPU translateX Spring Toggles */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        {(
                          [
                            { key: 'allowUploads', label: t('header.perm.uploads'), val: roomSettings.allowUploads },
                            { key: 'allowClipboard', label: t('header.perm.clipboard'), val: roomSettings.allowClipboard },
                            { key: 'allowChat', label: t('header.perm.chat'), val: roomSettings.allowChat },
                          ] as const
                        ).map((perm) => (
                          <button
                            key={perm.key}
                            type="button"
                            role="switch"
                            aria-checked={perm.val}
                            disabled={!isHost || savingRoom}
                            onClick={() => onUpdateRoomSettings({ [perm.key]: !perm.val })}
                            className={`apple-press p-2.5 rounded-xl border text-start transition-colors disabled:opacity-60 flex items-center justify-between gap-2 ${
                              perm.val
                                ? 'bg-emerald-500/10 border-emerald-500/30'
                                : `${islandCard} ${islandMuted}`
                            }`}
                          >
                            <div className="min-w-0">
                              <span className="text-[11px] font-semibold block truncate">{perm.label}</span>
                              <span className={`text-[10px] font-mono block ${perm.val ? islandMuted : ''}`}>
                                {perm.val ? t('common.enabled') : t('common.disabled')}
                              </span>
                            </div>
                            <span
                              aria-hidden="true"
                              className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 shrink-0 ${
                                perm.val ? 'bg-emerald-500' : isDark ? 'bg-white/15' : 'bg-black/15'
                              }`}
                            >
                              <m.span
                                initial={false}
                                animate={{ x: perm.val ? (dir === 'rtl' ? -12 : 12) : 0 }}
                                transition={{ type: 'spring', stiffness: 550, damping: 32 }}
                                className="w-3 h-3 rounded-full bg-white shadow-sm block"
                              />
                            </span>
                          </button>
                        ))}
                      </div>
                    </m.div>
                  )}

                  {/* TAB 3: CUSTOMIZE */}
                  {islandTab === 'customize' && (
                    <m.div
                      {...getIslandTabPanelProps('customize')}
                      key="island-tab-customize"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.14, ease: 'easeOut' }}
                      className="space-y-3"
                    >
                      <div className={`rounded-2xl border p-3.5 space-y-2.5 ${islandCard}`}>
                        <div className="flex items-center justify-between">
                          <span className={`text-[10px] font-mono uppercase tracking-wider ${islandMuted}`}>
                            {t('header.accentColor')}
                          </span>
                          <span className={`text-[11px] font-mono ${islandMuted}`}>
                            {t(`accent.${uiPrefs.accentColor}`)}
                          </span>
                        </div>
                        <div className="flex items-center gap-3">
                          {(Object.keys(ACCENT_PRESETS) as AccentPreset[]).map((key) => {
                            const preset = ACCENT_PRESETS[key];
                            const active = uiPrefs.accentColor === key;
                            const accentLabel = t(`accent.${key}`);
                            return (
                              <m.button
                                key={key}
                                type="button"
                                whileTap={{ scale: 0.9 }}
                                onClick={() => onUpdateUiPrefs({ accentColor: key })}
                                className="relative w-8 h-8 rounded-full flex items-center justify-center"
                                style={{ background: preset.hex }}
                                title={accentLabel}
                                aria-label={accentLabel}
                                aria-pressed={active}
                              >
                                {active && (
                                  <m.span
                                    initial={{ scale: 0.78, opacity: 0 }}
                                    animate={{ scale: 1, opacity: 1 }}
                                    className={`absolute -inset-1 rounded-full border-2 pointer-events-none ${
                                      isDark ? 'border-white' : 'border-[#111827]'
                                    }`}
                                    transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                                  />
                                )}
                                {active && <Check className="w-3.5 h-3.5 text-white relative z-10" />}
                              </m.button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Language Selector Card */}
                      <div className={`rounded-2xl border p-3.5 space-y-2.5 ${islandCard}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-[10px] font-mono uppercase tracking-wider flex items-center gap-1.5 ${islandMuted}`}>
                            <Globe className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span>{t('header.language')}</span>
                          </span>
                          <span className={`text-[11px] font-mono truncate ${islandMuted}`}>
                            {uiPrefs.language === 'auto'
                              ? `${t('header.languageAuto')} · ${activeLocaleMeta.nativeName}`
                              : activeLocaleMeta.nativeName}
                          </span>
                        </div>
                        <fieldset className="flex flex-wrap items-center gap-1.5 border-0 p-0 m-0 min-w-0">
                          <legend className="sr-only">{t('header.language')}</legend>
                          <label
                            className={`relative cursor-pointer apple-press inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                              uiPrefs.language === 'auto'
                                ? `${islandPillActive} border-transparent font-semibold`
                                : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                            }`}
                          >
                            <input
                              type="radio"
                              className="sr-only peer"
                              name={`${idPrefix}-language`}
                              value="auto"
                              checked={uiPrefs.language === 'auto'}
                              onChange={() => onUpdateUiPrefs({ language: 'auto' })}
                            />
                            <span>{t('header.languageAuto')}</span>
                          </label>
                          {LOCALE_METADATA.map((item) => {
                            const active = uiPrefs.language === item.code;
                            return (
                              <label
                                key={item.code}
                                className={`relative cursor-pointer apple-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                                  active
                                    ? `${islandPillActive} border-transparent font-semibold`
                                    : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                                }`}
                              >
                                <input
                                  type="radio"
                                  className="sr-only peer"
                                  name={`${idPrefix}-language`}
                                  value={item.code}
                                  checked={active}
                                  onChange={() => onUpdateUiPrefs({ language: item.code })}
                                />
                                <span lang={item.code} dir={item.dir} className="inline-flex items-center gap-1.5">
                                  <span>{item.nativeName}</span>
                                  {item.dir === 'rtl' && (
                                    <span
                                      lang={locale}
                                      dir={dir}
                                      className={`text-[9px] font-mono uppercase px-1 py-0.25 rounded ${
                                        active
                                          ? isDark
                                            ? 'bg-black/15 text-[#0B0B0E]'
                                            : 'bg-white/20 text-white'
                                          : isDark
                                          ? 'bg-white/10 text-zinc-300'
                                          : 'bg-black/[0.08] text-gray-700'
                                      }`}
                                    >
                                      {t('header.languageRtlBadge')}
                                    </span>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                        </fieldset>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <m.button
                          type="button"
                          whileTap={{ scale: 0.97 }}
                          onClick={onToggleTheme}
                          className={`p-2.5 rounded-xl border text-start transition-colors ${islandCard} ${islandHoverBg}`}
                        >
                          <span className="text-[11px] font-semibold block">{t('header.theme')}</span>
                          <span className={`text-[10px] font-mono ${islandMuted}`}>
                            {isDark ? t('header.themeDark') : t('header.themeLight')}
                          </span>
                        </m.button>

                        {(
                          [
                            {
                              key: 'confettiEnabled',
                              label: t('header.confetti'),
                              onLabel: t('common.on'),
                              offLabel: t('common.off'),
                              val: uiPrefs.confettiEnabled,
                            },
                            {
                              key: 'soundEnabled',
                              label: t('header.alertVibration'),
                              onLabel: t('common.on'),
                              offLabel: t('common.off'),
                              val: uiPrefs.soundEnabled,
                            },
                            {
                              key: 'compactStage',
                              label: t('header.dropZone'),
                              onLabel: t('header.dropZoneCompact'),
                              offLabel: t('header.dropZoneSpacious'),
                              val: uiPrefs.compactStage,
                            },
                            {
                              key: 'autoClearCompletedTransfers',
                              label: t('header.autoClearTray'),
                              onLabel: t('common.on'),
                              offLabel: t('common.off'),
                              val: uiPrefs.autoClearCompletedTransfers,
                            },
                          ] as const
                        ).map((pref) => (
                          <m.button
                            key={pref.key}
                            type="button"
                            role="switch"
                            aria-checked={pref.val}
                            whileTap={{ scale: 0.97 }}
                            onClick={() => onUpdateUiPrefs({ [pref.key]: !pref.val })}
                            className={`p-2.5 rounded-xl border text-start transition-colors ${
                              pref.val
                                ? isDark
                                  ? 'bg-white/[0.08] border-white/20'
                                  : 'bg-black/[0.06] border-black/15'
                                : `${islandCard} ${islandMuted}`
                            }`}
                          >
                            <span className="text-[11px] font-semibold block">{pref.label}</span>
                            <span className={`text-[10px] font-mono ${pref.val ? islandMuted : ''}`}>
                              {pref.val ? pref.onLabel : pref.offLabel}
                            </span>
                          </m.button>
                        ))}

                        <m.button
                          type="button"
                          role="switch"
                          aria-checked={uiPrefs.desktopNotificationsEnabled}
                          whileTap={{ scale: 0.97 }}
                          onClick={async () => {
                            if (uiPrefs.desktopNotificationsEnabled) {
                              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
                              return;
                            }
                            const permission = await requestDesktopNotificationPermission();
                            if (permission === 'granted') {
                              onUpdateUiPrefs({ desktopNotificationsEnabled: true });
                            } else if (permission === 'denied') {
                              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
                              onShowToast?.(t('header.desktopAlertsBlocked'), 'warning');
                            } else if (permission === 'unsupported') {
                              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
                              onShowToast?.(t('header.desktopAlertsUnsupported'), 'warning');
                            } else {
                              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
                              onShowToast?.(t('header.desktopAlertsDenied'), 'info');
                            }
                          }}
                          className={`p-2.5 rounded-xl border text-start transition-colors ${
                            uiPrefs.desktopNotificationsEnabled
                              ? isDark
                                ? 'bg-white/[0.08] border-white/20'
                                : 'bg-black/[0.06] border-black/15'
                              : `${islandCard} ${islandMuted}`
                          }`}
                        >
                          <span className="text-[11px] font-semibold block">{t('header.desktopAlerts')}</span>
                          <span className={`text-[10px] font-mono ${uiPrefs.desktopNotificationsEnabled ? islandMuted : ''}`}>
                            {uiPrefs.desktopNotificationsEnabled ? t('common.on') : t('common.off')}
                          </span>
                        </m.button>
                      </div>
                    </m.div>
                  )}
                </div>
              </m.div>
            )}
          </AnimatePresence>

          {isChunkLoading && (
            <div
              role="progressbar"
              aria-label={chunkLoadingLabel ? `${t('common.loading')} ${chunkLoadingLabel}` : t('common.loading')}
              data-testid="header-chunk-progress"
              className="absolute bottom-0 inset-x-0 h-0.5 overflow-hidden pointer-events-none"
              style={{ background: 'var(--accent-soft)' }}
            >
              <div
                className="h-full w-2/5 rounded-full ab-indeterminate-bar"
                style={{ background: 'var(--accent)' }}
              />
            </div>
          )}
        </m.div>
      </header>
    </>
  );
};
