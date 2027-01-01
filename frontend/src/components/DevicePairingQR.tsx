import { serverUrl } from '../utils/serverUrl';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import React, { useId } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  X,
  Battery,
  BatteryCharging,
  ShieldCheck,
  RefreshCw,
  Activity,
} from 'lucide-react';
import type { ConnectedDevice, ServerInfo } from '../hooks/useWebSocket';
import { 
  M3AirDropIcon, 
  M3CopyIcon, 
  M3CheckIcon 
} from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import {
  TICKET_EXPIRING_THRESHOLD_SECONDS,
  buildPairingBaseUrl,
  formatTicketCountdown,
} from '../utils/pairing';
import { usePairingState } from '../hooks/usePairingState';
import {
  PairingAddressModeToggle,
  PairingIpSelector,
  PairingProtocolToggle,
  PairingQrFrame,
  PairingTicketRefreshButton,
} from './PairingControls';
import { AccessibleCopyButton } from './AccessibleCopyButton';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { TlsFingerprintCard } from './TlsFingerprintCard';
import { buildDuplicateDeviceTagMap } from '../utils/verificationCode';
import { useTranslation } from '../i18n';

interface DevicePairingQRProps {
  isOpen: boolean;
  onClose: () => void;
  serverInfo: ServerInfo | null;
  devices: ConnectedDevice[];
  myDeviceId: string;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  onOpenDiagnostics?: () => void;
}

export const DevicePairingQR: React.FC<DevicePairingQRProps> = ({
  isOpen,
  onClose,
  serverInfo,
  devices,
  myDeviceId,
  officeSecurityEnabled = false,
  officePin = '',
  onOpenDiagnostics,
}) => {
  const { t } = useTranslation();
  const titleId = useId();

  const isHost = Boolean(serverInfo?.isHost);
  const canUseQrJoinTickets = isCapabilitySupported(serverInfo?.capabilities, 'qrJoinTickets');
  const shouldFetchTicket = isOpen && officeSecurityEnabled && isHost && canUseQrJoinTickets;
  const {
    loadingTicket,
    ticketStatus,
    remainingSeconds,
    ticketError,
    autoRefreshCount,
    ticketRotatedNotice,
    refreshJoinTicket,
    formattedPairingCode,
    loadingCode,
    codeError,
    codeCountdownLabel,
    codeRefreshAriaLabel,
    codeRotatedNotice,
    hasValidCode,
    refreshPairingCode,
    selectIp,
    setProtocol,
    setAddressMode,
    hasHttps,
    useHttps,
    hasMdns,
    useMdns,
    activeIp,
    fallbackIpPort,
    joinUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    ticketButtonLabel,
  } = usePairingState({
    serverInfo,
    enabled: shouldFetchTicket,
    codeEnabled: isOpen && isHost,
    resetKey: officePin,
  });

  const autoRefreshSeconds = Math.max(0, remainingSeconds - TICKET_EXPIRING_THRESHOLD_SECONDS);

  const linkKickerText = !shouldFetchTicket
    ? t('pairing.directBrowserLink')
    : ticketError
      ? t('pairing.singleUseLinkError')
      : !hasValidTicket || autoRefreshSeconds <= 0
        ? t('pairing.singleUseLinkRefreshing')
        : t('pairing.singleUseLinkAutoRefresh', {
            time: formatTicketCountdown(autoRefreshSeconds),
          });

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
        className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-ab-textSecondary flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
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
                  {shouldFetchTicket && (
                    <PairingTicketRefreshButton
                      loading={loadingTicket}
                      status={ticketStatus}
                      label={ticketButtonLabel}
                      onRefresh={refreshJoinTicket}
                      testId="pairing-ticket-refresh"
                      variant="modal"
                    />
                  )}
                </div>
              )}
            </div>

            {/* Protocol & Address Mode Toggles */}
            {(hasHttps || hasMdns) && (
              <div className="mb-3 flex flex-col items-center gap-2">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {hasHttps && (
                    <PairingProtocolToggle
                      useHttps={useHttps}
                      onSelectProtocol={setProtocol}
                    />
                  )}

                  {hasMdns && (
                    <PairingAddressModeToggle
                      useMdns={useMdns}
                      onSelectAddressMode={setAddressMode}
                    />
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
            <PairingQrFrame
              variant="modal"
              isPending={shouldFetchTicket && !hasValidTicket}
              error={ticketError}
              onRetry={refreshJoinTicket}
              errorTestId="pairing-qr-error"
              loadingTestId="pairing-qr-loading"
              autoRefreshCount={autoRefreshCount}
              autoRefreshTestId="pairing-qr-autorefresh-status"
            >
              <QRCodeSVG
                value={currentUrl}
                size={180}
                level="H"
                marginSize={4}
                title={qrLabel}
                aria-label={qrLabel}
              />
            </PairingQrFrame>

            <LiveStatusRegion
              politeness="polite"
              active={Boolean(ticketRotatedNotice)}
              data-testid="pairing-modal-ticket-rotated-notice"
              className="mt-2 text-[11px] font-medium text-ab-statusSuccess text-center"
            >
              {t('pairing.ticketRotatedAfterUse')}
            </LiveStatusRegion>

            {/* Active 6-Digit Pairing Code (Host-only) */}
            {isHost && (
              <div
                data-testid="pairing-modal-code-card"
                className="mt-3.5 p-3 bg-[#F8FAFC] dark:bg-[#0E1117] rounded-xl border border-[#E2E8F0] dark:border-white/[0.08] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <span className="ab-kicker block">
                    {t('pairing.tabSixDigitCode')}
                  </span>
                  <LiveStatusRegion
                    politeness="assertive"
                    active={Boolean(codeError)}
                    data-testid="pairing-modal-code-error"
                    className="text-xs text-ab-statusDanger font-medium block mt-0.5"
                  >
                    {t('pairing.codeError')}
                  </LiveStatusRegion>
                  {!codeError && (!hasValidCode ? (
                    <span className="text-xs text-ab-textSecondary block mt-0.5">
                      {t('pairing.codeLoading')}
                    </span>
                  ) : (
                    <>
                      <span
                        dir="ltr"
                        data-testid="pairing-modal-code-value"
                        className="font-mono text-lg font-bold tracking-[0.14em] text-[#0F172A] dark:text-[#F8FAFC] tabular-nums block mt-0.5 select-all text-start"
                      >
                        {formattedPairingCode}
                      </span>
                      <span className="text-[11px] text-ab-textSecondary truncate block mt-0.5">
                        {t('pairing.codeCompactHint', { url: joinUrl || '/join' })}
                      </span>
                    </>
                  ))}
                  <LiveStatusRegion
                    politeness="polite"
                    active={Boolean(!codeError && hasValidCode && codeRotatedNotice)}
                    data-testid="pairing-modal-code-rotated-notice"
                    className="text-[11px] font-medium text-ab-statusSuccess block mt-0.5"
                  >
                    {t('pairing.codeRotatedAfterUse')}
                  </LiveStatusRegion>
                </div>

                <button
                  type="button"
                  onClick={() => void refreshPairingCode()}
                  disabled={loadingCode}
                  data-testid="pairing-modal-code-refresh"
                  aria-label={codeRefreshAriaLabel}
                  className="ab-btn ab-btn-ghost ab-target-min px-2.5 py-1.5 rounded-xl text-[11px] font-medium tabular-nums shrink-0 inline-flex items-center gap-1.5 disabled:opacity-60"
                >
                  <RefreshCw className={`w-3 h-3 ${loadingCode ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{codeCountdownLabel}</span>
                </button>
              </div>
            )}

            {/* Direct Link & Copy */}
            <div className="mt-4 p-3 bg-[#F8FAFC] dark:bg-[#0E1117] rounded-xl border border-[#E2E8F0] dark:border-white/[0.08] flex items-center justify-between gap-2">
              <div className="overflow-hidden min-w-0">
                <span className="ab-kicker block tabular-nums">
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
              <AccessibleCopyButton
                data-testid="pairing-modal-copy-link"
                statusTestId="pairing-modal-copy-link-status"
                text={currentUrl}
                disabled={!currentUrl}
                description={t('pairing.copyJoinLink')}
                copiedStatusMessage={t('pairing.linkCopied')}
                failedStatusMessage={t('pairing.linkCopyFailed')}
                idleIcon={<M3CopyIcon className="w-3.5 h-3.5" />}
                copiedIcon={<M3CheckIcon className="w-3.5 h-3.5 text-ab-statusSuccess" />}
                copiedLabelClassName="text-ab-statusSuccess font-semibold"
                className="ab-btn ab-btn-ghost px-3 py-1.5 rounded-xl text-xs shrink-0 disabled:opacity-40 disabled:pointer-events-none"
              />
            </div>

            {serverInfo?.tlsFingerprint && (
              <TlsFingerprintCard
                fingerprint={serverInfo.tlsFingerprint}
                label={t('pairing.tlsFingerprint')}
                certDownloadHref={serverUrl('/api/office/tls-cert')}
                profileDownloadHref={serverUrl('/api/office/tls-cert?format=mobileconfig')}
                qrBaseUrl={buildPairingBaseUrl(serverInfo, {
                  selectedIp: activeIp,
                  protocol: 'http',
                  addressMode: useMdns ? 'mdns' : 'ip',
                })}
                className="mt-2.5"
              />
            )}

            {/* Wi-Fi IP Dropdown if multiple */}
            {serverInfo && (
              <PairingIpSelector
                allIps={serverInfo.allIps}
                activeIp={activeIp}
                onSelectIp={selectIp}
                variant="modal"
              />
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
                {(() => {
                  const duplicateDeviceTags = buildDuplicateDeviceTagMap(
                    devices,
                    (device) => device.id,
                    (device) => device.name
                  );
                  return devices.map((device) => {
                    const isMe = device.id === myDeviceId;
                    const collisionTag = duplicateDeviceTags.get(device.id) ?? '';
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
                            {collisionTag && (
                              <span
                                data-testid="peer-collision-tag"
                                className="inline-flex items-center px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold shrink-0"
                                style={{
                                  background: 'var(--surface)',
                                  color: 'var(--text-secondary)',
                                  border: '1px solid var(--border)',
                                }}
                                title={t('roomDirectory.duplicateNameTagTitle', { tag: collisionTag })}
                              >
                                #{collisionTag}
                              </span>
                            )}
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
                  });
                })()}
              </ScrollableRegion>
            </div>

            {/* Compact Recovery Link */}
            {onOpenDiagnostics && (
              <div className="mt-3 text-center">
                <button
                  type="button"
                  onClick={onOpenDiagnostics}
                  className="apple-press ab-target-min inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white underline underline-offset-4 transition-colors"
                >
                  <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('pairing.troubleModalLink')}</span>
                </button>
              </div>
            )}

            {/* Done Button */}
            <button
              type="button"
              onClick={onClose}
              className="ab-btn ab-btn-primary mt-5 w-full py-3 px-4 text-xs sm:text-sm"
            >
              {t('common.done')}
            </button>
    </AccessibleModal>
  );
};
