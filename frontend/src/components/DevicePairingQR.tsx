import { serverUrl } from '../utils/serverUrl';
import React, { useState, useId } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  X,
  Battery,
  BatteryCharging,
  Wifi,
  ShieldCheck,
  Lock,
  RefreshCw,
  Download,
  AlertCircle,
} from 'lucide-react';
import type { ConnectedDevice, ServerInfo } from '../hooks/useWebSocket';
import { 
  M3AirDropIcon, 
  M3CopyIcon, 
  M3CheckIcon 
} from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { copyToClipboard } from '../utils/clipboard';
import {
  TICKET_EXPIRING_THRESHOLD_SECONDS,
  buildPairingBaseUrl,
  formatNetworkIpOptionLabel,
  formatPairingQrLabel,
  formatTicketCountdown,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingAddressMode,
} from '../utils/pairing';
import { usePairingTicket } from '../hooks/usePairingTicket';
import { LiveStatusRegion } from './LiveStatusRegion';
import { AccessibleModal } from './AccessibleModal';
import { ScrollableRegion } from './ScrollableRegion';
import { useTranslation } from '../i18n';

interface DevicePairingQRProps {
  isOpen: boolean;
  onClose: () => void;
  serverInfo: ServerInfo | null;
  devices: ConnectedDevice[];
  myDeviceId: string;
  officeSecurityEnabled?: boolean;
  officePin?: string;
}

export const DevicePairingQR: React.FC<DevicePairingQRProps> = ({
  isOpen,
  onClose,
  serverInfo,
  devices,
  myDeviceId,
  officeSecurityEnabled = false,
  officePin = '',
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const [selectedIp, setSelectedIp] = useState<string>('');
  const [protocol, setProtocol] = useState<'https' | 'http'>('http');
  const [addressModeOverride, setAddressModeOverride] = useState<PairingAddressMode | null>(null);

  const isHost = Boolean(serverInfo?.isHost);
  const shouldFetchTicket = isOpen && officeSecurityEnabled && isHost;
  const {
    joinTicket,
    loadingTicket,
    status: ticketStatus,
    remainingSeconds,
    error: ticketError,
    autoRefreshCount,
    refreshJoinTicket,
  } = usePairingTicket({
    enabled: shouldFetchTicket,
    resetKey: officePin,
  });

  const hasHttps = Boolean(serverInfo?.httpsPort);
  const useHttps = hasHttps && protocol === 'https';
  const hasMdns = Boolean(serverInfo?.mdnsActive && serverInfo?.localHostname);
  const defaultAddressMode = resolveDefaultAddressMode(serverInfo);
  const addressMode: PairingAddressMode = hasMdns
    ? (addressModeOverride ?? defaultAddressMode)
    : 'ip';
  const useMdns = hasMdns && addressMode === 'mdns';

  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  const activePort = useHttps ? serverInfo?.httpsPort : serverInfo?.port;
  const fallbackIpPort = activeIp && activePort ? `${activeIp}:${activePort}` : '';
  const baseUrl = buildPairingBaseUrl(serverInfo, { selectedIp, protocol, addressMode });
  const hasValidTicket = Boolean(joinTicket) && ticketStatus !== 'expired' && !ticketError;
  const currentUrl = resolvePairingUrl(baseUrl, {
    requiresTicket: shouldFetchTicket,
    ticket: hasValidTicket ? joinTicket : '',
  });
  const qrLabel = formatPairingQrLabel(currentUrl);
  const countdownText = formatTicketCountdown(remainingSeconds);
  const autoRefreshSeconds = Math.max(0, remainingSeconds - TICKET_EXPIRING_THRESHOLD_SECONDS);

  const ticketButtonLabel =
    ticketStatus === 'error'
      ? t('pairing.ticketRetry')
      : ticketStatus === 'expired'
        ? t('pairing.ticketExpired')
        : hasValidTicket
          ? t('pairing.expiresIn', { time: countdownText })
          : t('pairing.ticketRefreshing');

  const linkKickerText = !shouldFetchTicket
    ? t('pairing.directBrowserLink')
    : ticketError
      ? t('pairing.singleUseLinkError')
      : !hasValidTicket || autoRefreshSeconds <= 0
        ? t('pairing.singleUseLinkRefreshing')
        : t('pairing.singleUseLinkAutoRefresh', {
            time: formatTicketCountdown(autoRefreshSeconds),
          });

  const handleCopy = async () => {
    if (!currentUrl) return;
    const success = await copyToClipboard(currentUrl);
    if (success) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-md p-6 sm:p-7 transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-ab-textSecondary flex items-center justify-center transition-colors"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4" />
      </button>

      {/* Title with AirDrop Radar Icon */}
      <div className="text-center mb-5">
        <div className="relative inline-flex items-center justify-center w-12 h-12 rounded-xl bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11] mb-3">
          <M3AirDropIcon className="w-6 h-6" filled />
        </div>
        <h2 id={titleId} className="font-display text-lg sm:text-xl font-bold text-[#0F172A] dark:text-[#F1F5F9]">
          {t('pairing.modalTitle')}
        </h2>
              <p className="text-xs text-ab-textSecondary mt-1 max-w-xs mx-auto">
                {t('pairing.modalSubtitle')}
              </p>
              {officeSecurityEnabled && (officePin || isHost) && (
                <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                  {officePin && (
                    <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full ab-badge-success text-xs font-mono font-semibold tabular-nums">
                      <span>{t('pairing.roomPin', { pin: officePin })}</span>
                    </div>
                  )}
                  {isHost && (
                    <button
                      type="button"
                      onClick={() => void refreshJoinTicket()}
                      disabled={loadingTicket}
                      data-testid="pairing-ticket-refresh"
                      className={`apple-press inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11px] font-medium tabular-nums transition-colors disabled:opacity-60 ${
                        ticketStatus === 'error'
                          ? 'bg-rose-500/10 text-ab-statusDanger border-rose-500/25'
                          : 'bg-[#2563EB]/10 text-ab-accent border-[#2563EB]/25 hover:bg-[#2563EB]/15'
                      }`}
                      title={t('pairing.ticketTitle')}
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingTicket ? 'animate-spin' : ''}`} aria-hidden="true" />
                      <span>{ticketButtonLabel}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Protocol & Address Mode Toggles */}
            {(hasHttps || hasMdns) && (
              <div className="mb-3 flex flex-col items-center gap-2">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {hasHttps && (
                    <div
                      className="inline-flex items-center p-0.5 rounded-full bg-[#F1F5F9] dark:bg-white/[0.06] border border-[#E2E8F0] dark:border-white/[0.08]"
                      role="group"
                      aria-label="Pairing protocol"
                    >
                      <button
                        type="button"
                        onClick={() => setProtocol('https')}
                        aria-pressed={useHttps}
                        className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                          useHttps
                            ? 'bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11]'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                        }`}
                      >
                        <Lock className="w-3 h-3" />
                        <span>HTTPS (PWA)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setProtocol('http')}
                        aria-pressed={!useHttps}
                        className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                          !useHttps
                            ? 'bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11]'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                        }`}
                      >
                        HTTP
                      </button>
                    </div>
                  )}

                  {hasMdns && (
                    <div
                      className="inline-flex items-center p-0.5 rounded-full bg-[#F1F5F9] dark:bg-white/[0.06] border border-[#E2E8F0] dark:border-white/[0.08]"
                      role="group"
                      aria-label="Pairing address mode"
                    >
                      <button
                        type="button"
                        onClick={() => setAddressModeOverride('mdns')}
                        aria-pressed={useMdns}
                        className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                          useMdns
                            ? 'bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11]'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                        }`}
                      >
                        .local
                      </button>
                      <button
                        type="button"
                        onClick={() => setAddressModeOverride('ip')}
                        aria-pressed={!useMdns}
                        className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                          !useMdns
                            ? 'bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11]'
                            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                        }`}
                      >
                        IP
                      </button>
                    </div>
                  )}
                </div>

                <p className="text-[11px] text-ab-textSecondary text-center max-w-xs leading-snug">
                  {useMdns
                    ? useHttps
                      ? t('pairing.descMdnsHttps')
                      : t('pairing.descMdnsHttp')
                    : useHttps
                      ? t('pairing.descIpHttps')
                      : t('pairing.descIpHttp')}
                </p>
              </div>
            )}

            {/* QR Code Container */}
            <div
              className={`flex flex-col items-center justify-center p-3.5 rounded-xl border mx-auto w-fit ${
                shouldFetchTicket && !hasValidTicket
                  ? 'bg-[#F8FAFC] dark:bg-[#0E1117] border-[#E2E8F0] dark:border-white/[0.08]'
                  : 'bg-white border-[#E2E8F0]'
              }`}
            >
              <LiveStatusRegion
                politeness="assertive"
                active={Boolean(shouldFetchTicket && !hasValidTicket && ticketError)}
                data-testid="pairing-qr-error"
                className="w-[180px] h-[180px] flex flex-col items-center justify-center text-center gap-2.5 px-3"
              >
                <AlertCircle className="w-6 h-6 text-ab-statusDanger shrink-0" aria-hidden="true" />
                <p className="text-xs font-medium text-ab-statusDanger leading-snug">
                  {t('pairing.ticketError')}
                </p>
                <button
                  type="button"
                  onClick={() => void refreshJoinTicket()}
                  className="bento-btn-secondary px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3 h-3" aria-hidden="true" />
                  <span>{t('pairing.ticketRetry')}</span>
                </button>
              </LiveStatusRegion>
              <LiveStatusRegion
                politeness="polite"
                active={Boolean(shouldFetchTicket && !hasValidTicket && !ticketError)}
                data-testid="pairing-qr-loading"
                className="w-[180px] h-[180px] flex flex-col items-center justify-center text-center gap-2.5 px-3"
              >
                <RefreshCw className="w-5 h-5 text-ab-accent animate-spin" aria-hidden="true" />
                <span className="text-xs text-ab-textSecondary">{t('pairing.ticketLoading')}</span>
              </LiveStatusRegion>
              <LiveStatusRegion
                politeness="polite"
                visuallyHidden
                active={autoRefreshCount > 0}
                data-testid="pairing-qr-autorefresh-status"
              >
                {autoRefreshCount > 0 ? t('pairing.ticketAutoRefreshed') : null}
              </LiveStatusRegion>
              {(!shouldFetchTicket || hasValidTicket) && (
                <QRCodeSVG
                  value={currentUrl}
                  size={180}
                  level="H"
                  marginSize={4}
                  title={qrLabel}
                  aria-label={qrLabel}
                />
              )}
            </div>

            {/* Direct Link & Copy */}
            <div className="mt-4 p-3 bg-[#F8FAFC] dark:bg-[#0E1117] rounded-xl border border-[#E2E8F0] dark:border-white/[0.08] flex items-center justify-between gap-2">
              <div className="overflow-hidden min-w-0">
                <span className="bento-kicker block tabular-nums">
                  {linkKickerText}
                </span>
                {shouldFetchTicket && !hasValidTicket ? (
                  <span
                    className={`text-xs truncate block mt-0.5 ${
                      ticketError ? 'text-ab-statusDanger font-medium' : 'text-ab-textSecondary'
                    }`}
                  >
                    {ticketError ? t('pairing.ticketErrorHint') : t('pairing.ticketLoading')}
                  </span>
                ) : (
                  <span dir="ltr" className="text-xs font-mono text-ab-accent font-medium truncate block tabular-nums mt-0.5 text-start">
                    {currentUrl}
                  </span>
                )}
                {useMdns && fallbackIpPort && (!shouldFetchTicket || hasValidTicket) && (
                  <span className="text-[11px] text-ab-textSecondary truncate block tabular-nums mt-0.5">
                    {t('pairing.fallbackIp')}{' '}
                    <span dir="ltr" className="font-mono inline-block">
                      {fallbackIpPort}
                    </span>
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={handleCopy}
                disabled={!currentUrl}
                className="bento-btn-secondary px-3 py-1.5 rounded-xl text-xs shrink-0 disabled:opacity-40 disabled:pointer-events-none"
              >
                {copied ? (
                  <>
                    <M3CheckIcon className="w-3.5 h-3.5 text-ab-statusSuccess" />
                    <span className="text-ab-statusSuccess font-semibold">{t('common.copied')}</span>
                  </>
                ) : (
                  <>
                    <M3CopyIcon className="w-3.5 h-3.5" />
                    <span>{t('common.copy')}</span>
                  </>
                )}
              </button>
            </div>

            {useHttps && serverInfo?.tlsFingerprint && (
              <div className="mt-2.5 p-2.5 rounded-xl bg-[#F8FAFC] dark:bg-[#0E1117] border border-[#E2E8F0] dark:border-white/[0.08] flex items-center justify-between gap-2 text-[11px]">
                <div className="min-w-0">
                  <span className="font-semibold text-[#0F172A] dark:text-[#E2E8F0] block">
                    {t('pairing.tlsFingerprint')}
                  </span>
                  <span dir="ltr" className="font-mono text-[10px] text-[#64748B] dark:text-[#94A3B8] truncate block text-start">
                    {serverInfo.tlsFingerprint}
                  </span>
                </div>
                <a
                  href={serverUrl('/api/office/tls-cert')}
                  download="airbridge-local-cert.pem"
                  className="bento-btn-secondary px-2.5 py-1 rounded-lg text-[11px] shrink-0 inline-flex items-center gap-1"
                >
                  <Download className="w-3 h-3" />
                  <span>{t('pairing.certDownload')}</span>
                </a>
              </div>
            )}

            {/* Wi-Fi IP Dropdown if multiple */}
            {serverInfo && serverInfo.allIps.length > 1 && (
              <div className="mt-3 flex items-center gap-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
                <Wifi className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
                <span className="shrink-0">{t('pairing.networkIpShort')}</span>
                <select
                  value={activeIp}
                  onChange={(e) => {
                    setSelectedIp(e.target.value);
                    setAddressModeOverride('ip');
                  }}
                  className="bento-input rounded-xl px-2.5 py-1 text-xs font-mono tabular-nums"
                >
                  {serverInfo.allIps.map((ip) => (
                    <option key={ip.address} value={ip.address}>
                      {formatNetworkIpOptionLabel(ip)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Connected Devices List */}
            <div className="mt-4 border-t border-black/[0.06] dark:border-white/[0.06] pt-3.5">
              <div className="flex items-center justify-between text-xs mb-2">
                <span className="font-display font-bold text-[#0F1115] dark:text-[#F3F4F6]">
                  {t('header.connectedDevices')} ({devices.length})
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ab-badge-success text-[11px] font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{t('shareDownload.directLan')}</span>
                </span>
              </div>

              <ScrollableRegion
                role="region"
                aria-label={t('pairing.activeDevices')}
                className="space-y-1.5 max-h-32 overflow-y-auto pe-1"
              >
                {devices.map((device) => {
                  const isMe = device.id === myDeviceId;
                  return (
                    <div
                      key={device.id}
                      className="flex items-center justify-between p-2.5 rounded-xl bg-[#F8FAFC] dark:bg-[#0B0F19] border border-black/[0.04] dark:border-white/[0.06] text-xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-lg bg-white dark:bg-[#161E2E] border border-black/[0.05] dark:border-white/[0.08] flex items-center justify-center shrink-0">
                          <DeviceOsIcon os={device.os || device.name} className="w-4 h-4" active />
                        </div>
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="font-medium text-[#0F1115] dark:text-[#F3F4F6] truncate">{device.name}</span>
                          {isMe && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/[0.06] dark:bg-white/[0.1] text-ab-textSecondary font-mono shrink-0">
                              {t('common.you')}
                            </span>
                          )}
                        </div>
                      </div>

                      {device.battery && (
                        <div className="flex items-center gap-1 text-ab-textSecondary text-[11px] font-mono tabular-nums shrink-0">
                          {device.battery.charging ? (
                            <BatteryCharging className="w-3.5 h-3.5 text-ab-statusSuccess" />
                          ) : (
                            <Battery className="w-3.5 h-3.5" />
                          )}
                          <span>{device.battery.level}%</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </ScrollableRegion>
            </div>

            {/* Done Button */}
            <button
              type="button"
              onClick={onClose}
              className="bento-btn-primary mt-5 w-full py-3 px-4 text-xs sm:text-sm"
            >
              {t('common.done')}
            </button>
    </AccessibleModal>
  );
};
