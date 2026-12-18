import { serverUrl } from '../utils/serverUrl';
import React, { useState } from 'react';
import { ExternalLink, Globe, QrCode, WifiOff } from 'lucide-react';
import type { ConnectedDevice, ChatMessage, ServerInfo } from '../hooks/useWebSocket';
import { deduplicateDevices } from '../hooks/useWebSocket';
import { getAuthHeaders } from '../utils/device';
import { M3BatteryPill, M3VolumeIcon, M3VibrateIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { getHostLabel } from '../utils/deviceOs';

interface DeviceRemoteToolsProps {
  isConnected: boolean;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  chatMessages: ChatMessage[];
  serverInfo?: ServerInfo | null;
  onRingPhone: () => void;
  onPingMac: () => void;
  onSendMessage: (text: string) => void;
  showToast: (msg: string) => void;
  onOpenChat?: () => void;
  onOpenPairing?: () => void;
  onOpenDiagnostics?: () => void;
}

export const DeviceRemoteTools: React.FC<DeviceRemoteToolsProps> = ({
  isConnected,
  devices,
  myDeviceId,
  serverInfo,
  onRingPhone,
  onPingMac,
  showToast,
  onOpenPairing,
  onOpenDiagnostics,
}) => {
  const [remoteUrl, setRemoteUrl] = useState('');
  const [isRingingLocal, setIsRingingLocal] = useState(false);
  const [fallbackConnectedAt] = useState(() => Date.now());

  const hostLabel = getHostLabel(serverInfo);
  const isHost = Boolean(serverInfo?.isHost);

  const handleOpenRemoteUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isConnected || !remoteUrl.trim()) return;

    let formattedUrl = remoteUrl.trim();
    if (!/^https?:\/\//i.test(formattedUrl)) {
      formattedUrl = 'https://' + formattedUrl;
    }

    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: formattedUrl }),
      });

      if (res.ok) {
        showToast(`Opened on ${hostLabel}`);
        setRemoteUrl('');
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || `Only ${hostLabel} can open URLs in the host browser`);
      } else {
        showToast('Failed to open URL');
      }
    } catch {
      showToast('Error sending URL');
    }
  };

  const triggerRingPhone = () => {
    if (!isConnected) return;
    setIsRingingLocal(true);
    onRingPhone();
    showToast('Ringing paired phones...');
    setTimeout(() => setIsRingingLocal(false), 5000);
  };

  const triggerPingMac = () => {
    if (!isConnected) return;
    onPingMac();
    showToast(`Chime played on ${hostLabel}`);
  };

  const cleanDevices = deduplicateDevices(devices);
  const otherDevices = myDeviceId
    ? cleanDevices.filter((d) => d.id !== myDeviceId)
    : cleanDevices;
  const mobilePeers = otherDevices.filter((d) => d.os === 'Android' || d.os === 'iOS');
  const hasRemotePeers = otherDevices.length > 0;
  const hasMobilePeers = mobilePeers.length > 0;
  const displayDevices =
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

  return (
    <div className="max-w-3xl mx-auto w-full space-y-6">
      {!hasRemotePeers && onOpenPairing && (
        <div
          className="ab-card-flush px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label="Pair a device for remote tools"
        >
          <p className="text-xs sm:text-sm" style={{ color: 'var(--text-secondary)' }}>
            No remote devices connected yet. Pair a phone or laptop to unlock Find Phone and remote tools.
          </p>
          <button
            type="button"
            onClick={onOpenPairing}
            className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Pair a device</span>
          </button>
        </div>
      )}

      {/* Connected Devices */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h1 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
            Devices
          </h1>
          <span
            className="text-xs font-mono"
            style={{ color: isConnected ? 'var(--text-tertiary)' : 'var(--status-danger-text)' }}
          >
            {isConnected
              ? `${displayDevices.length} online`
              : displayDevices.length > 0
              ? `${displayDevices.length} cached · Offline`
              : '0 online · Offline'}
          </span>
        </div>

        {displayDevices.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {displayDevices.map((device) => (
              <div
                key={device.id}
                className={`ab-card-flush px-4 py-3 flex items-center justify-between gap-3 ${!isConnected ? 'opacity-75' : ''}`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                  >
                    <DeviceOsIcon os={device.os || device.name} className="w-5 h-5" active={isConnected} />
                  </div>
                  <div className="min-w-0">
                    <p className="font-display text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                      {device.name}
                    </p>
                    <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                      {device.os}
                    </p>
                  </div>
                </div>

                {!isConnected ? (
                  <span className="text-[11px] font-mono font-semibold shrink-0" style={{ color: 'var(--status-danger-text)' }}>
                    Offline
                  </span>
                ) : device.battery ? (
                  <M3BatteryPill level={device.battery.level} charging={device.battery.charging} />
                ) : (
                  <span className="text-[11px] font-mono" style={{ color: 'var(--status-success-text)' }}>
                    Online
                  </span>
                )}
              </div>
            ))}
          </div>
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
                  No devices reachable while offline
                </p>
                <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Reconnect to the AirBridge host to view online peers.
                </p>
              </div>
            </div>
            {onOpenDiagnostics && (
              <button type="button" onClick={onOpenDiagnostics} className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0">
                Run Diagnostics
              </button>
            )}
          </div>
        )}
      </div>

      {/* Remote Actions */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
            Remote Actions
          </h2>
          {!isConnected && (
            <span className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
              Unavailable while offline
            </span>
          )}
        </div>

        <div className="ab-card divide-y" style={{ borderColor: 'var(--border)' }}>
          <div className="p-4 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VibrateIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--success)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Find Phone
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {hasMobilePeers
                    ? 'Ring and vibrate connected mobile devices'
                    : 'Connect an Android or iOS device to use Find Phone'}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={triggerRingPhone}
              disabled={!isConnected || !hasMobilePeers || isRingingLocal}
              title={
                !isConnected
                  ? 'Reconnect to ring paired phones'
                  : hasMobilePeers
                  ? 'Ring paired phones'
                  : 'Pair a mobile device first'
              }
              className={`shrink-0 ${
                isRingingLocal
                  ? 'ab-btn bg-rose-600 text-white h-9 px-4 text-xs'
                  : 'ab-btn ab-btn-primary h-9 px-4 text-xs'
              }`}
            >
              {isRingingLocal ? 'Ringing...' : 'Ring'}
            </button>
          </div>

          <div className="p-4 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VolumeIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Ping {hostLabel}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  Play an audio chime on {hostLabel} speakers
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={triggerPingMac}
              disabled={!isConnected}
              className="ab-btn ab-btn-ghost h-9 px-4 text-xs shrink-0"
            >
              Ping
            </button>
          </div>

          {isHost && (
            <div className="p-4 space-y-3" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-3 min-w-0">
                <Globe className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Open URL on {hostLabel}
                  </p>
                  <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                    Launch any webpage in the host browser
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
                  <span>Open</span>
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
