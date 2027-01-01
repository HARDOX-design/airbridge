import React, { useEffect, useId, useRef, useState } from 'react';
import {
  ExternalLink,
  Globe,
  Lock,
  MousePointer2,
  Music,
  Power,
  QrCode,
  Send,
  SlidersHorizontal,
} from 'lucide-react';
import { getAsyncActionControlState } from '../utils/aria';
import type { ConnectedDevice, RingTarget, RoomDirectoryEntry, RoomSettings, ServerInfo, ShowToastOptions } from '../hooks/useWebSocket';
import type { MediaAction, RemoteMediaState } from '../utils/remoteMedia';
import { deduplicateDevices } from '../hooks/useWebSocket';
import { buildRingPickerPeers } from '../utils/commandPalette';
import {
  RING_ALL_MOBILE_VALUE,
  buildRingDeviceArgs,
  isMobileDeviceOs,
  resolveSelectedRingTargetId,
} from '../utils/targetedRing';
import { requestHostAction } from '../utils/hostActions';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { getRemoteInputCapabilities } from '../utils/remoteInput';
import { normalizeHandoffUrl } from '../utils/urlLinks';
import { M3VolumeIcon, M3VibrateIcon } from './M3Icons';
import { IosShortcutToolsCard } from './IosShortcutGuide';
import { RemoteHostCommandsCard } from './RemoteHostCommandsCard';
import { RemoteInputCard } from './RemoteInputCard';
import { RemoteMediaCard } from './RemoteMediaCard';
import { INTERACTIVE_FOCUS_RING_CLASS, SwitchTrack } from './InteractiveSurface';
import { getHostLabel } from '../utils/deviceOs';
import {
  buildDuplicateDeviceTagMap,
  formatDisambiguatedDeviceName,
} from '../utils/verificationCode';
import { getFallbackLang, useTranslation } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import type { PeerPreference } from '../utils/peerPreferences';

type ToolsSubView = 'utilities' | 'hostControls';
const TOOLS_SUB_VIEWS: readonly ToolsSubView[] = ['utilities', 'hostControls'];

type HostControlSettingKey =
  | 'allowRemoteInput'
  | 'allowRemoteMediaControl'
  | 'allowRemoteHostCommands';

interface DeviceRemoteToolsProps {
  isConnected: boolean;
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  myDeviceId?: string;
  serverInfo?: ServerInfo | null;
  roomSettings?: RoomSettings;
  mediaState?: RemoteMediaState | null;
  mediaControls?: {
    requestState?: () => void;
    sendCommand?: (action: MediaAction) => boolean;
    seek?: (positionMs: number) => boolean;
    selectPlayer?: (player: string) => boolean;
    setVolume?: (volume: number) => boolean;
    setMute?: (muted?: boolean) => boolean;
  };
  onRequestMediaState?: () => void;
  onSendMediaCommand?: (action: MediaAction) => boolean;
  onSeekMedia?: (positionMs: number) => boolean;
  onSelectMediaPlayer?: (player: string) => boolean;
  onSetHostVolume?: (volume: number) => boolean;
  onSetHostMute?: (muted?: boolean) => boolean;
  onSendRemoteInput?: (payload: Record<string, unknown>) => boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onPingMac: () => void;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
  peerPreferences?: Record<string, PeerPreference>;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  onOpenPairing?: () => void;
}

export const DeviceRemoteTools: React.FC<DeviceRemoteToolsProps> = ({
  isConnected,
  devices,
  roomDirectory = [],
  myDeviceId,
  serverInfo,
  roomSettings,
  mediaState = null,
  mediaControls,
  onRequestMediaState,
  onSendMediaCommand,
  onSeekMedia,
  onSelectMediaPlayer,
  onSetHostVolume,
  onSetHostMute,
  onSendRemoteInput,
  onUpdateRoomSettings,
  onRingDevice,
  onPingMac,
  onSendUrlToDevice,
  peerPreferences = {},
  showToast,
  onOpenPairing,
}) => {
  const { t, locale } = useTranslation();
  const ringTargetSelectId = useId();
  const [activeSubView, setActiveSubView] = useState<ToolsSubView>('utilities');
  const [updatingPermissionKey, setUpdatingPermissionKey] = useState<HostControlSettingKey | null>(null);
  const [remoteUrl, setRemoteUrl] = useState('');
  const [selectedUrlTargetId, setSelectedUrlTargetId] = useState<string>('');
  const [selectedRingTargetId, setSelectedRingTargetId] = useState<string>('');
  const [isRingingLocal, setIsRingingLocal] = useState(false);
  const ringCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<ToolsSubView>({
    tabs: TOOLS_SUB_VIEWS,
    activeTab: activeSubView,
    onChange: setActiveSubView,
    labelKey: 'tools.viewTabsAria',
  });

  useEffect(() => {
    return () => {
      if (ringCooldownTimerRef.current !== null) {
        clearTimeout(ringCooldownTimerRef.current);
        ringCooldownTimerRef.current = null;
      }
    };
  }, []);

  const LOCAL_HOST_TARGET = '__local_host__';
  const hostLabel = getHostLabel(serverInfo);
  const isHost = Boolean(serverInfo?.isHost);
  const canOpenUrlOnHost =
    isHost && isCapabilitySupported(serverInfo?.capabilities, 'openUrl');
  const supportsRemoteMedia = isCapabilitySupported(
    serverInfo?.capabilities,
    'remoteMediaControl'
  );
  const supportsRemoteInput = isCapabilitySupported(
    serverInfo?.capabilities,
    'remoteInputControl'
  );
  const supportsIosShortcutShare = isCapabilitySupported(
    serverInfo?.capabilities,
    'iosShortcutShare'
  );
  const remoteInputCapabilities = getRemoteInputCapabilities(
    serverInfo?.capabilities
  );
  const canUpdateRoomSettings = isCapabilitySupported(
    serverInfo?.capabilities,
    'roomSettings'
  );
  const allowRemoteMediaControl = Boolean(
    roomSettings?.allowRemoteMediaControl ??
      serverInfo?.roomSettings?.allowRemoteMediaControl
  );
  const supportsRemoteHostCommands = Boolean(
    serverInfo?.capabilities?.remoteHostCommands === true
  );
  const allowRemoteHostCommands = Boolean(
    roomSettings?.allowRemoteHostCommands ??
      serverInfo?.roomSettings?.allowRemoteHostCommands
  );
  const remoteHostCommandPresetFlags =
    roomSettings?.remoteHostCommandPresets ??
    serverInfo?.roomSettings?.remoteHostCommandPresets;
  const supportedHostCommandPresets =
    serverInfo?.capabilities?.remoteHostCommandPresets;
  const allowRemoteInput = Boolean(
    roomSettings?.allowRemoteInput ??
      serverInfo?.roomSettings?.allowRemoteInput
  );

  const hostControlPermissions = [
    {
      key: 'allowRemoteInput' as const,
      label: t('tools.inputTitle'),
      enabled: allowRemoteInput,
      supported: supportsRemoteInput,
      icon: MousePointer2,
    },
    {
      key: 'allowRemoteMediaControl' as const,
      label: t('tools.mediaTitle'),
      enabled: allowRemoteMediaControl,
      supported: supportsRemoteMedia,
      icon: Music,
    },
    {
      key: 'allowRemoteHostCommands' as const,
      label: t('tools.hostCmdTitle'),
      enabled: allowRemoteHostCommands,
      supported: supportsRemoteHostCommands,
      icon: Power,
    },
  ];
  const activeHostControlsCount = hostControlPermissions.filter((item) => item.enabled).length;
  const totalHostControlsCount = hostControlPermissions.length;
  const showRemoteInputPanel = supportsRemoteInput && allowRemoteInput;
  const showRemoteMediaPanel = supportsRemoteMedia && allowRemoteMediaControl;
  const showRemoteHostCommandsPanel = supportsRemoteHostCommands && allowRemoteHostCommands;
  const hasAnyActiveHostPanel =
    showRemoteInputPanel || showRemoteMediaPanel || showRemoteHostCommandsPanel;

  const handleToggleHostPermission = async (
    key: HostControlSettingKey,
    nextValue: boolean
  ) => {
    if (!isHost || !canUpdateRoomSettings || !onUpdateRoomSettings || updatingPermissionKey !== null) {
      return;
    }
    setUpdatingPermissionKey(key);
    try {
      await onUpdateRoomSettings({ [key]: nextValue });
    } finally {
      setUpdatingPermissionKey(null);
    }
  };

  const cleanDevices = deduplicateDevices(devices);
  const otherDevices = myDeviceId
    ? cleanDevices.filter((d) => d.id !== myDeviceId)
    : cleanDevices;
  const mobilePeers = otherDevices.filter((d) => isMobileDeviceOs(d.os));
  const resolvedMobilePeers = buildRingPickerPeers(
    mobilePeers,
    peerPreferences,
    roomDirectory
  );
  const effectiveRingTargetId = resolveSelectedRingTargetId(
    selectedRingTargetId,
    resolvedMobilePeers
  );
  const selectedRingPeer = resolvedMobilePeers.find(
    (entry) => entry.device.id === effectiveRingTargetId
  );
  const hasRemotePeers = otherDevices.length > 0;
  const hasMobilePeers = resolvedMobilePeers.length > 0;

  const effectiveUrlTargetId =
    selectedUrlTargetId === LOCAL_HOST_TARGET && canOpenUrlOnHost
      ? LOCAL_HOST_TARGET
      : selectedUrlTargetId && otherDevices.some((d) => d.id === selectedUrlTargetId)
      ? selectedUrlTargetId
      : otherDevices.length > 0
      ? otherDevices[0].id
      : canOpenUrlOnHost
      ? LOCAL_HOST_TARGET
      : '';

  const isLocalHostTarget = effectiveUrlTargetId === LOCAL_HOST_TARGET;
  const getUrlTargetBaseLabel = (dev: ConnectedDevice) =>
    (dev.roomAlias && dev.roomAlias.trim()) || dev.name;
  const urlTargetDuplicateTags = buildDuplicateDeviceTagMap(
    otherDevices,
    (dev) => dev.id,
    getUrlTargetBaseLabel
  );
  const selectedPeer = !isLocalHostTarget
    ? otherDevices.find((d) => d.id === effectiveUrlTargetId) || null
    : null;
  const canSubmitUrl =
    isConnected &&
    Boolean(remoteUrl.trim()) &&
    Boolean(effectiveUrlTargetId) &&
    (isLocalHostTarget ? canOpenUrlOnHost : Boolean(onSendUrlToDevice));

  const handleOpenRemoteUrl = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isConnected || !remoteUrl.trim()) return;

    const formattedUrl = normalizeHandoffUrl(remoteUrl);
    if (!formattedUrl) {
      showToast(t('ws.urlErrorInvalidUrl'), 'error');
      return;
    }

    if (!isLocalHostTarget) {
      if (!effectiveUrlTargetId || !onSendUrlToDevice) {
        showToast(t('ws.urlErrorInvalidTarget'), 'error');
        return;
      }
      const targetLabel = selectedPeer
        ? formatDisambiguatedDeviceName(
            getUrlTargetBaseLabel(selectedPeer),
            urlTargetDuplicateTags.get(selectedPeer.id)
          )
        : undefined;
      const sent = onSendUrlToDevice(effectiveUrlTargetId, formattedUrl, targetLabel);
      if (sent) {
        setRemoteUrl('');
      }
      return;
    }

    const forbiddenError = t('tools.openUrlHostOnly', { host: hostLabel });
    const fallbackError = t('tools.openUrlFailed');
    const networkError = t('tools.openUrlError');
    const result = await requestHostAction(
      '/api/open-url',
      { url: formattedUrl },
      {
        forbiddenError,
        fallbackError,
        networkError,
        unavailableError: t('errors.featureUnavailable'),
      }
    );

    if (result.ok) {
      showToast(t('tools.openedOnHost', { host: hostLabel }), 'success');
      setRemoteUrl('');
    } else {
      const errMsg = result.error || fallbackError;
      const isLocalized =
        errMsg === forbiddenError ||
        errMsg === fallbackError ||
        errMsg === networkError ||
        errMsg === t('errors.featureUnavailable');
      showToast(
        errMsg,
        'error',
        isLocalized ? undefined : { lang: getFallbackLang(locale, true) }
      );
    }
  };

  const triggerPingMac = () => {
    if (!isConnected) return;
    onPingMac();
  };
  const ringButtonState = getAsyncActionControlState(
    !isConnected || !hasMobilePeers,
    isRingingLocal
  );

  const triggerRingPhone = () => {
    if (!ringButtonState.isInteractive || ringCooldownTimerRef.current !== null) return;
    const { target, targetDeviceId, targetLabel } = buildRingDeviceArgs(
      effectiveRingTargetId,
      resolvedMobilePeers
    );
    setIsRingingLocal(true);
    onRingDevice(target, targetDeviceId, targetLabel);
    ringCooldownTimerRef.current = setTimeout(() => {
      ringCooldownTimerRef.current = null;
      setIsRingingLocal(false);
    }, 5000);
  };

  const hostControlsCountText = t('tools.hostControlsCountBadge', {
    active: activeHostControlsCount,
    total: totalHostControlsCount,
  });

  return (
    <div className="max-w-[840px] mx-auto w-full space-y-5">
      {!hasRemotePeers && onOpenPairing && (
        <div
          className="ab-card-flush px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label={t('tools.pairForRemoteToolsAria')}
        >
          <p className="text-xs sm:text-sm" style={{ color: 'var(--text-secondary)' }}>
            {t('header.noPeers')}
          </p>
          <button
            type="button"
            onClick={onOpenPairing}
            className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('header.pair')}</span>
          </button>
        </div>
      )}

      {/* Tools Header + Segmented Sub-Navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-0.5">
        <div className="flex items-center gap-2.5">
          <h2
            className="font-display text-lg font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('tools.title')}
          </h2>
          {!isConnected && (
            <span
              className="text-[11px] font-mono px-2 py-0.5 rounded-full"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              {t('common.offline')}
            </span>
          )}
        </div>

        <div
          {...getTabListProps()}
          data-testid="tools-subview-tabs"
          className="inline-flex items-center p-1 rounded-full self-start sm:self-auto"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            {...getTabProps('utilities')}
            data-testid="tools-tab-utilities"
            className={`min-h-[32px] px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors cursor-pointer ${INTERACTIVE_FOCUS_RING_CLASS}`}
            style={
              activeSubView === 'utilities'
                ? {
                    background: 'var(--surface)',
                    color: 'var(--text-primary)',
                    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
                  }
                : {
                    color: 'var(--text-secondary)',
                  }
            }
          >
            {t('tools.tabQuickUtilities')}
          </button>
          <button
            {...getTabProps('hostControls')}
            data-testid="tools-tab-host-controls"
            className={`min-h-[32px] px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors inline-flex items-center gap-1.5 cursor-pointer ${INTERACTIVE_FOCUS_RING_CLASS}`}
            style={
              activeSubView === 'hostControls'
                ? {
                    background: 'var(--surface)',
                    color: 'var(--text-primary)',
                    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
                  }
                : {
                    color: 'var(--text-secondary)',
                  }
            }
          >
            <span>{t('tools.tabHostControls')}</span>
            <span aria-hidden="true" className="opacity-50">·</span>
            <span
              data-testid="tools-host-controls-badge"
              className={
                activeHostControlsCount > 0
                  ? 'font-semibold text-emerald-700 dark:text-emerald-300'
                  : ''
              }
            >
              {hostControlsCountText}
            </span>
          </button>
        </div>
      </div>

      {/* Quick Utilities Subview */}
      {activeSubView === 'utilities' && (
        <div
          {...getTabPanelProps('utilities')}
          data-testid="tools-quick-utilities-panel"
          className="space-y-4"
        >
          {/* Top Row: Two-Column Desktop Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Find My Phone */}
            <article
              className="ab-card rounded-2xl p-5 flex flex-col justify-between gap-5"
              data-testid="tools-find-phone-card"
            >
              <div className="flex items-start gap-3.5 min-w-0">
                <div
                  className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: isConnected ? 'var(--success)' : 'var(--text-tertiary)',
                  }}
                >
                  <M3VibrateIcon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3
                    className="font-display text-sm font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('tools.findPhone')}
                  </h3>
                  <p
                    className="text-xs mt-1 leading-relaxed"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('tools.findPhoneDesc')}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap sm:flex-nowrap">
                <label htmlFor={ringTargetSelectId} className="sr-only">
                  {t('tools.ringTargetDeviceAria')}
                </label>
                <select
                  id={ringTargetSelectId}
                  value={effectiveRingTargetId}
                  onChange={(e) => setSelectedRingTargetId(e.target.value)}
                  disabled={!isConnected || !hasMobilePeers}
                  className="ab-input h-9 px-2.5 text-xs flex-1 min-w-[9rem]"
                >
                  {resolvedMobilePeers.map(({ device, displayName }) => (
                    <option key={device.id} value={device.id}>
                      {`${displayName} (${device.os})`}
                    </option>
                  ))}
                  <option value={RING_ALL_MOBILE_VALUE}>
                    {t('commandPalette.ringAllMobile')}
                  </option>
                </select>

                <button
                  type="button"
                  onClick={triggerRingPhone}
                  disabled={ringButtonState.disabled}
                  aria-disabled={ringButtonState['aria-disabled']}
                  aria-busy={ringButtonState['aria-busy']}
                  title={
                    selectedRingPeer
                      ? t('tools.ringSpecificDevice', { name: selectedRingPeer.displayName })
                      : t('commandPalette.ringAllMobile')
                  }
                  className={`shrink-0 ${
                    isRingingLocal
                      ? 'ab-btn bg-rose-600 text-white h-9 px-4 text-xs aria-disabled:opacity-60 aria-disabled:cursor-not-allowed'
                      : 'ab-btn ab-btn-primary h-9 px-4 text-xs'
                  }`}
                >
                  {isRingingLocal ? t('tools.ringingDevice') : t('tools.ringDevice')}
                </button>
              </div>
            </article>

            {/* Ping Host Computer */}
            <article
              className="ab-card rounded-2xl p-5 flex flex-col justify-between gap-5"
              data-testid="tools-ping-host-card"
            >
              <div className="flex items-start gap-3.5 min-w-0">
                <div
                  className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)',
                  }}
                >
                  <M3VolumeIcon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3
                    className="font-display text-sm font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('tools.pingHost')}
                  </h3>
                  <p
                    className="text-xs mt-1 leading-relaxed"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('tools.pingHostDesc')}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  onClick={triggerPingMac}
                  disabled={!isConnected}
                  className="ab-btn ab-btn-ghost h-9 px-4 text-xs shrink-0"
                >
                  {t('tools.pingHost')}
                </button>
              </div>
            </article>
          </div>

          {/* Bottom Row: Full-Width Send URL to Device */}
          <article
            className="ab-card rounded-2xl p-5 flex flex-col gap-4"
            data-testid="remote-send-url-card"
          >
            <div className="flex items-start gap-3.5 min-w-0">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)',
                }}
              >
                <Globe className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h3
                  className="font-display text-sm font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('tools.sendUrlTitle')}
                </h3>
                <p
                  className="text-xs mt-1 leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('tools.sendUrlDesc')}
                </p>
              </div>
            </div>

            {otherDevices.length > 0 || canOpenUrlOnHost ? (
              <form onSubmit={handleOpenRemoteUrl} className="space-y-2.5">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <select
                    aria-label={t('tools.sendUrlTargetLabel')}
                    data-testid="remote-url-target-select"
                    value={effectiveUrlTargetId}
                    onChange={(e) => setSelectedUrlTargetId(e.target.value)}
                    disabled={!isConnected}
                    className="ab-input text-xs h-9 px-3 sm:w-52 shrink-0 disabled:opacity-50"
                  >
                    {otherDevices.map((dev) => {
                      const label = formatDisambiguatedDeviceName(
                        getUrlTargetBaseLabel(dev),
                        urlTargetDuplicateTags.get(dev.id)
                      );
                      return (
                        <option key={dev.id} value={dev.id}>
                          {label} ({dev.os})
                        </option>
                      );
                    })}
                    {canOpenUrlOnHost && (
                      <option value={LOCAL_HOST_TARGET}>
                        {t('tools.sendUrlThisHost', { host: hostLabel })}
                      </option>
                    )}
                  </select>
                  <input
                    type="text"
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    disabled={!isConnected}
                    placeholder="https://example.com"
                    data-testid="remote-url-input"
                    className="ab-input flex-1 text-xs h-9 px-3.5 disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={!canSubmitUrl}
                    data-testid="remote-url-submit"
                    className="ab-btn ab-btn-primary h-9 px-4 text-xs w-full sm:w-auto shrink-0"
                  >
                    <span>
                      {isLocalHostTarget ? t('common.open') : t('tools.sendLink')}
                    </span>
                    {isLocalHostTarget ? (
                      <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </form>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                {t('tools.sendUrlNoPeers')}
              </p>
            )}
          </article>

          {supportsIosShortcutShare && (
            <IosShortcutToolsCard
              isConnected={isConnected}
              capabilities={serverInfo?.capabilities}
            />
          )}

          {activeHostControlsCount === 0 && (
            <p
              className="text-xs px-1"
              style={{ color: 'var(--text-secondary)' }}
              data-testid="tools-host-controls-off-hint"
            >
              {t('tools.hostControlsOffHint')}
            </p>
          )}
        </div>
      )}

      {/* Host Controls Subview */}
      {activeSubView === 'hostControls' && (
        <div
          {...getTabPanelProps('hostControls')}
          data-testid="tools-host-controls-panel"
          className="space-y-4"
        >
          {/* Unified Host Permissions Strip */}
          <section
            className="ab-card rounded-2xl p-4 sm:p-5 space-y-3.5"
            data-testid="host-permissions-bar"
            aria-label={t('tools.hostPermissionsTitle')}
          >
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="flex items-start gap-2.5 min-w-0">
                <div
                  className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--accent)',
                  }}
                >
                  <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h3
                    className="font-display text-sm font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t('tools.hostPermissionsTitle')}
                  </h3>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    {isHost
                      ? t('tools.hostPermissionsHostDesc')
                      : t('tools.hostPermissionsPeerDesc', { host: hostLabel })}
                  </p>
                </div>
              </div>
              <span
                className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-semibold border shrink-0 ${
                  activeHostControlsCount > 0
                    ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                    : ''
                }`}
                style={
                  activeHostControlsCount === 0
                    ? {
                        background: 'var(--surface-alt)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-secondary)',
                      }
                    : undefined
                }
              >
                {hostControlsCountText}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {hostControlPermissions.map((item) => {
                const Icon = item.icon;
                if (isHost) {
                  const isBusy = updatingPermissionKey === item.key;
                  const controlState = getAsyncActionControlState(
                    !canUpdateRoomSettings || !onUpdateRoomSettings || !item.supported,
                    isBusy
                  );
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="switch"
                      aria-checked={item.enabled}
                      disabled={controlState.disabled}
                      aria-disabled={controlState['aria-disabled']}
                      aria-busy={controlState['aria-busy']}
                      data-testid={`host-permission-toggle-${item.key}`}
                      onClick={() => {
                        if (controlState.isInteractive) {
                          void handleToggleHostPermission(item.key, !item.enabled);
                        }
                      }}
                      className={`p-3 rounded-xl border text-start transition-colors flex items-center justify-between gap-2.5 ${INTERACTIVE_FOCUS_RING_CLASS} ${
                        controlState.isInteractive
                          ? 'cursor-pointer'
                          : 'opacity-55 cursor-not-allowed'
                      } ${
                        item.enabled
                          ? 'bg-emerald-500/10 border-emerald-500/30'
                          : ''
                      }`}
                      style={
                        item.enabled
                          ? undefined
                          : {
                              background: 'var(--surface-alt)',
                              borderColor: 'var(--border)',
                            }
                      }
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className="w-4 h-4 shrink-0"
                          style={{
                            color: item.enabled ? 'var(--accent)' : 'var(--text-secondary)',
                          }}
                          aria-hidden="true"
                        />
                        <span className="min-w-0">
                          <span
                            className="text-xs font-semibold block truncate"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {item.label}
                          </span>
                          <span
                            className="text-[11px] font-mono block"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {item.enabled ? t('common.enabled') : t('common.disabled')}
                          </span>
                        </span>
                      </span>
                      <SwitchTrack checked={item.enabled} />
                    </button>
                  );
                }

                return (
                  <div
                    key={item.key}
                    data-testid={`host-permission-status-${item.key}`}
                    className="p-3 rounded-xl border flex items-center justify-between gap-2.5"
                    style={{
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Icon
                        className="w-4 h-4 shrink-0"
                        style={{
                          color: item.enabled ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                        aria-hidden="true"
                      />
                      <span
                        className="text-xs font-semibold truncate"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.label}
                      </span>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${
                        item.enabled
                          ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                          : ''
                      }`}
                      style={
                        item.enabled
                          ? undefined
                          : {
                              background: 'var(--surface)',
                              borderColor: 'var(--border)',
                              color: 'var(--text-secondary)',
                            }
                      }
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          item.enabled ? 'bg-emerald-500' : 'bg-zinc-400 dark:bg-zinc-500'
                        }`}
                      />
                      <span>{item.enabled ? t('common.enabled') : t('common.disabled')}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Enabled Host Control Panels */}
          {hasAnyActiveHostPanel ? (
            <div className="space-y-4">
              {showRemoteInputPanel && (
                <div className="ab-card rounded-2xl overflow-hidden">
                  <RemoteInputCard
                    isConnected={isConnected}
                    isHost={isHost}
                    hostLabel={hostLabel}
                    allowRemoteInput={allowRemoteInput}
                    canUpdateRoomSettings={canUpdateRoomSettings}
                    capabilities={remoteInputCapabilities}
                    onSendRemoteInput={onSendRemoteInput}
                    onUpdateRoomSettings={onUpdateRoomSettings}
                  />
                </div>
              )}

              {showRemoteMediaPanel && (
                <div className="ab-card rounded-2xl overflow-hidden">
                  <RemoteMediaCard
                    isConnected={isConnected}
                    isHost={isHost}
                    hostLabel={hostLabel}
                    allowRemoteMediaControl={allowRemoteMediaControl}
                    canUpdateRoomSettings={canUpdateRoomSettings}
                    mediaState={mediaState}
                    onRequestMediaState={onRequestMediaState ?? mediaControls?.requestState}
                    onSendMediaCommand={onSendMediaCommand ?? mediaControls?.sendCommand}
                    onSeekMedia={onSeekMedia ?? mediaControls?.seek}
                    onSelectMediaPlayer={onSelectMediaPlayer ?? mediaControls?.selectPlayer}
                    onSetHostVolume={onSetHostVolume ?? mediaControls?.setVolume}
                    onSetHostMute={onSetHostMute ?? mediaControls?.setMute}
                    onUpdateRoomSettings={onUpdateRoomSettings}
                  />
                </div>
              )}

              {showRemoteHostCommandsPanel && (
                <div className="ab-card rounded-2xl overflow-hidden">
                  <RemoteHostCommandsCard
                    isConnected={isConnected}
                    isHost={isHost}
                    hostLabel={hostLabel}
                    allowRemoteHostCommands={allowRemoteHostCommands}
                    presetFlags={remoteHostCommandPresetFlags}
                    supportedPresets={supportedHostCommandPresets}
                    canUpdateRoomSettings={canUpdateRoomSettings}
                    onUpdateRoomSettings={onUpdateRoomSettings}
                    showToast={showToast}
                  />
                </div>
              )}
            </div>
          ) : (
            <div
              className="ab-card rounded-2xl p-6 text-center flex flex-col items-center gap-2"
              data-testid="host-controls-empty-state"
            >
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Lock className="w-4 h-4" aria-hidden="true" />
              </div>
              <p
                className="font-display text-sm font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('tools.hostControlsNoneActiveTitle')}
              </p>
              <p
                className="text-xs max-w-md"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isHost
                  ? t('tools.hostControlsNoneActiveHostDesc')
                  : t('tools.hostControlsNoneActivePeerDesc', { host: hostLabel })}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
