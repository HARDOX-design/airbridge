import React, { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Globe, QrCode, Send, WifiOff } from 'lucide-react';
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
import { RoomDirectoryCard } from './RoomDirectoryCard';
import { getHostLabel } from '../utils/deviceOs';
import {
  buildDuplicateDeviceTagMap,
  formatDisambiguatedDeviceName,
} from '../utils/verificationCode';
import { getFallbackLang, useTranslation } from '../i18n';
import type { PeerPreference } from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';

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
  onUpdateRoomDirectoryEntry?: (
    deviceId: string,
    updates: { roomAlias?: string | null; isPinned?: boolean }
  ) => Promise<boolean>;
  onRemoveRoomDirectoryEntry?: (deviceId: string) => Promise<boolean>;
  pendingRoomDirectoryRemovals?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onRestorePeerPreference?: (snapshot: PeerPreference) => Promise<void> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  onOpenPairing?: () => void;
  onOpenDiagnostics?: () => void;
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
  onUpdateRoomDirectoryEntry,
  onRemoveRoomDirectoryEntry,
  pendingRoomDirectoryRemovals = [],
  peerPreferences = {},
  onToggleFavoritePeer,
  onRestorePeerPreference,
  onSetPeerNickname,
  showToast,
  onOpenPairing,
  onOpenDiagnostics,
}) => {
  const { t, locale } = useTranslation();
  const ringTargetSelectId = useId();
  const [remoteUrl, setRemoteUrl] = useState('');
  const [selectedUrlTargetId, setSelectedUrlTargetId] = useState<string>('');
  const [selectedRingTargetId, setSelectedRingTargetId] = useState<string>('');
  const [isRingingLocal, setIsRingingLocal] = useState(false);
  const ringCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [fallbackConnectedAt] = useState(() => Date.now());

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
  const displayDevices: ConnectedDevice[] =
    cleanDevices.length > 0
      ? cleanDevices
      : isConnected
      ? [
          {
            id: 'local_host',
            name: `${hostLabel} Host`,
            os: hostLabel as any,
            ip: serverInfo?.primaryIp || '127.0.0.1',
            connectedAt: fallbackConnectedAt,
            battery: null,
          },
        ]
      : [];

  const effectiveDirectory: RoomDirectoryEntry[] =
    roomDirectory.length > 0 || pendingRoomDirectoryRemovals.length > 0
      ? roomDirectory
      : displayDevices.map((dev) => ({
          deviceId: dev.id,
          roomAlias: dev.roomAlias ?? null,
          isPinned: Boolean(dev.isPinned),
          lastKnownName: dev.name,
          os: dev.os,
          lastSeenAt: dev.connectedAt,
          isOnline: isConnected,
          battery: dev.battery ?? null,
          ip: dev.ip,
        }));

  return (
    <div className="max-w-3xl mx-auto w-full space-y-6">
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

      {/* Room Directory */}
      {effectiveDirectory.length > 0 ||
      pendingRoomDirectoryRemovals.length > 0 ||
      Object.values(peerPreferences).some((p) => p.isFavorite) ? (
        <RoomDirectoryCard
          entries={effectiveDirectory}
          isHost={isHost}
          myDeviceId={myDeviceId}
          isConnected={isConnected}
          onUpdateEntry={onUpdateRoomDirectoryEntry}
          onRemoveEntry={onRemoveRoomDirectoryEntry}
          pendingRemovals={pendingRoomDirectoryRemovals}
          onOpenDiagnostics={onOpenDiagnostics}
          peerPreferences={peerPreferences}
          onToggleFavoritePeer={onToggleFavoritePeer}
          onRestorePeerPreference={onRestorePeerPreference}
          onSetPeerNickname={onSetPeerNickname}
          showToast={showToast}
        />
      ) : (
        <div className="ab-card-flush p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)', color: 'var(--text-tertiary)' }}
            >
              <WifiOff className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <p className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                {t('roomDirectory.emptyOfflineTitle')}
              </p>
              <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {t('roomDirectory.emptyOfflineDesc')}
              </p>
            </div>
          </div>
          {onOpenDiagnostics && (
            <button type="button" onClick={onOpenDiagnostics} className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0">
              {t('header.diagnostics')}
            </button>
          )}
        </div>
      )}

      {/* Remote Actions */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
            {t('tools.title')}
          </h2>
          {!isConnected && (
            <span className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
              {t('common.offline')}
            </span>
          )}
        </div>

        <div className="ab-card divide-y" style={{ borderColor: 'var(--border)' }}>
          {supportsRemoteInput && (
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
          )}

          {supportsRemoteMedia && (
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
          )}

          {supportsRemoteHostCommands && (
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
          )}

          <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VibrateIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--success)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('tools.findPhone')}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {t('tools.findPhoneDesc')}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap sm:flex-nowrap">
              <label htmlFor={ringTargetSelectId} className="sr-only">
                {t('tools.ringTargetDeviceAria')}
              </label>
              <select
                id={ringTargetSelectId}
                value={effectiveRingTargetId}
                onChange={(e) => setSelectedRingTargetId(e.target.value)}
                disabled={!isConnected || !hasMobilePeers}
                className="ab-input h-9 px-2.5 text-xs min-w-[10rem] max-w-[14rem]"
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
          </div>

          <div className="p-4 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VolumeIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('tools.pingHost')}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {t('tools.pingHostDesc')}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={triggerPingMac}
              disabled={!isConnected}
              className="ab-btn ab-btn-ghost h-9 px-4 text-xs shrink-0"
            >
              {t('tools.pingHost')}
            </button>
          </div>

          <div
            className="p-4 space-y-3"
            style={{ borderColor: 'var(--border)' }}
            data-testid="remote-send-url-card"
          >
            <div className="flex items-center gap-3 min-w-0">
              <Globe
                className="w-5 h-5 shrink-0"
                style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }}
              />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('tools.sendUrlTitle')}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {t('tools.sendUrlDesc')}
                </p>
              </div>
            </div>

            {otherDevices.length > 0 || canOpenUrlOnHost ? (
              <form onSubmit={handleOpenRemoteUrl} className="space-y-2.5">
                <div className="flex flex-col sm:flex-row gap-2">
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
              <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                {t('tools.sendUrlNoPeers')}
              </p>
            )}
          </div>

          {supportsIosShortcutShare && (
            <IosShortcutToolsCard
              isConnected={isConnected}
              capabilities={serverInfo?.capabilities}
            />
          )}
        </div>
      </div>
    </div>
  );
};
