import React, { useId, useState } from 'react';
import { ExternalLink, Globe, QrCode, WifiOff } from 'lucide-react';
import type { ConnectedDevice, RingTarget, RoomDirectoryEntry, ServerInfo, ShowToastOptions } from '../hooks/useWebSocket';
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
import { M3VolumeIcon, M3VibrateIcon } from './M3Icons';
import { RoomDirectoryCard } from './RoomDirectoryCard';
import { getHostLabel } from '../utils/deviceOs';
import { getFallbackLang, useTranslation } from '../i18n';
import type { PeerPreference } from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';

interface DeviceRemoteToolsProps {
  isConnected: boolean;
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  myDeviceId?: string;
  serverInfo?: ServerInfo | null;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onPingMac: () => void;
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
  onRingDevice,
  onPingMac,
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
  const [selectedRingTargetId, setSelectedRingTargetId] = useState<string>('');
  const [isRingingLocal, setIsRingingLocal] = useState(false);
  const [fallbackConnectedAt] = useState(() => Date.now());

  const hostLabel = getHostLabel(serverInfo);
  const isHost = Boolean(serverInfo?.isHost);
  const canOpenUrlOnHost =
    isHost && isCapabilitySupported(serverInfo?.capabilities, 'openUrl');

  const handleOpenRemoteUrl = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isConnected || !remoteUrl.trim()) return;

    let formattedUrl = remoteUrl.trim();
    if (!/^https?:\/\//i.test(formattedUrl)) {
      formattedUrl = 'https://' + formattedUrl;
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
    showToast(t('tools.chimePlayedOnHost', { host: hostLabel }), 'info');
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

  const triggerRingPhone = () => {
    if (!isConnected || !hasMobilePeers) return;
    const { target, targetDeviceId, targetLabel } = buildRingDeviceArgs(
      effectiveRingTargetId,
      resolvedMobilePeers
    );
    setIsRingingLocal(true);
    onRingDevice(target, targetDeviceId, targetLabel);
    setTimeout(() => setIsRingingLocal(false), 5000);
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
                disabled={!isConnected || !hasMobilePeers || isRingingLocal}
                title={
                  selectedRingPeer
                    ? t('tools.ringSpecificDevice', { name: selectedRingPeer.displayName })
                    : t('commandPalette.ringAllMobile')
                }
                className={`shrink-0 ${
                  isRingingLocal
                    ? 'ab-btn bg-rose-600 text-white h-9 px-4 text-xs'
                    : 'ab-btn ab-btn-primary h-9 px-4 text-xs'
                }`}
              >
                {t('tools.ringDevice')}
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

          {canOpenUrlOnHost && (
            <div className="p-4 space-y-3" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-3 min-w-0">
                <Globe className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('common.open')} ({hostLabel})
                  </p>
                  <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                    {t('tools.subtitle')}
                  </p>
                </div>
              </div>

              <form onSubmit={handleOpenRemoteUrl} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                  disabled={!isConnected}
                  placeholder="https://example.com"
                  className="ab-input flex-1 text-xs h-9 px-3.5 disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={!isConnected || !remoteUrl.trim()}
                  className="ab-btn ab-btn-primary h-9 px-4 text-xs w-full sm:w-auto shrink-0"
                >
                  <span>{t('common.open')}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
