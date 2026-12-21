import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { AlertCircle, ArrowRight, Check, Copy, RefreshCw, Wifi } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { usePairingTicket } from '../hooks/usePairingTicket';
import { LiveStatusRegion } from './LiveStatusRegion';
import { copyToClipboard } from '../utils/clipboard';
import {
  buildPairingBaseUrl,
  formatNetworkIpOptionLabel,
  formatPairingQrLabel,
  formatTicketCountdown,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingAddressMode,
} from '../utils/pairing';
import { useTranslation } from '../i18n';

interface FirstRunPairingStageProps {
  serverInfo: ServerInfo | null;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  onSkipToDropzone: () => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const FirstRunPairingStage: React.FC<FirstRunPairingStageProps> = ({
  serverInfo,
  officeSecurityEnabled = false,
  officePin = '',
  onSkipToDropzone,
  showToast,
}) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [selectedIp, setSelectedIp] = useState<string>('');
  const [addressModeOverride, setAddressModeOverride] = useState<PairingAddressMode | null>(null);

  const isHost = Boolean(serverInfo?.isHost);
  const shouldFetchTicket = officeSecurityEnabled && isHost;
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

  const hasMdns = Boolean(serverInfo?.mdnsActive && serverInfo?.localHostname);
  const defaultAddressMode = resolveDefaultAddressMode(serverInfo);
  const addressMode: PairingAddressMode = hasMdns
    ? (addressModeOverride ?? defaultAddressMode)
    : 'ip';
  const useMdns = hasMdns && addressMode === 'mdns';

  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  const fallbackIpPort = activeIp && serverInfo?.port ? `${activeIp}:${serverInfo.port}` : '';
  const baseUrl = buildPairingBaseUrl(serverInfo, { selectedIp, addressMode });
  const hasValidTicket = Boolean(joinTicket) && ticketStatus !== 'expired' && !ticketError;
  const currentUrl = resolvePairingUrl(baseUrl, {
    requiresTicket: shouldFetchTicket,
    ticket: hasValidTicket ? joinTicket : '',
  });
  const qrLabel = formatPairingQrLabel(currentUrl);
  const countdownText = formatTicketCountdown(remainingSeconds);

  const ticketButtonLabel =
    ticketStatus === 'error'
      ? t('pairing.ticketRetry')
      : ticketStatus === 'expired'
        ? t('pairing.ticketExpired')
        : hasValidTicket
          ? t('pairing.expiresIn', { time: countdownText })
          : t('pairing.ticketRefreshing');

  const handleCopy = async () => {
    if (!currentUrl) return;
    const success = await copyToClipboard(currentUrl);
    if (success) {
      setCopied(true);
      showToast?.(t('pairing.linkCopied'), 'success');
      setTimeout(() => setCopied(false), 1800);
    } else {
      showToast?.(t('pairing.linkCopyFailed'), 'error');
    }
  };

  return (
    <section
      aria-label={t('pairing.sectionLabel')}
      className="ab-card p-5 sm:p-7 transition-colors"
    >
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 sm:gap-8 items-center">
        {/* Left Column: QR Code, PIN Badge, LAN URL & IP Selector */}
        <div className="md:col-span-5 flex flex-col items-center justify-center gap-3">
          <div
            className={`p-3 rounded-xl border shadow-sm ${
              shouldFetchTicket && !hasValidTicket
                ? 'bg-[#F8FAFC] dark:bg-[#0E1117] border-[#E2E8F0] dark:border-white/[0.08]'
                : 'bg-white border-[#E2E8F0]'
            }`}
          >
            <LiveStatusRegion
              politeness="assertive"
              active={Boolean(shouldFetchTicket && !hasValidTicket && ticketError)}
              data-testid="first-run-qr-error"
              className="w-[160px] h-[160px] flex flex-col items-center justify-center text-center gap-2 px-2"
            >
              <AlertCircle className="w-5 h-5 text-ab-statusDanger shrink-0" aria-hidden="true" />
              <p className="text-[11px] font-medium text-ab-statusDanger leading-snug">
                {t('pairing.ticketError')}
              </p>
              <button
                type="button"
                onClick={() => void refreshJoinTicket()}
                className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full"
              >
                <RefreshCw className="w-3 h-3" aria-hidden="true" />
                <span>{t('pairing.ticketRetry')}</span>
              </button>
            </LiveStatusRegion>
            <LiveStatusRegion
              politeness="polite"
              active={Boolean(shouldFetchTicket && !hasValidTicket && !ticketError)}
              data-testid="first-run-qr-loading"
              className="w-[160px] h-[160px] flex flex-col items-center justify-center text-center gap-2 px-2"
            >
              <RefreshCw className="w-5 h-5 text-ab-accent animate-spin" aria-hidden="true" />
              <span className="text-[11px] text-ab-textSecondary">{t('pairing.ticketLoading')}</span>
            </LiveStatusRegion>
            <LiveStatusRegion
              politeness="polite"
              visuallyHidden
              active={autoRefreshCount > 0}
              data-testid="first-run-qr-autorefresh-status"
            >
              {autoRefreshCount > 0 ? t('pairing.ticketAutoRefreshed') : null}
            </LiveStatusRegion>
            {(!shouldFetchTicket || hasValidTicket) && (
              <QRCodeSVG
                value={currentUrl || 'http://localhost:5050'}
                size={160}
                level="H"
                marginSize={2}
                title={qrLabel}
                aria-label={qrLabel}
              />
            )}
          </div>

          {officeSecurityEnabled && (officePin || isHost) && (
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {officePin && (
                <span className="inline-flex items-center px-2.5 py-1 rounded-full ab-badge-success text-xs font-mono font-semibold tabular-nums">
                  {t('pairing.roomPin', { pin: officePin })}
                </span>
              )}
              {isHost && (
                <button
                  type="button"
                  onClick={() => void refreshJoinTicket()}
                  disabled={loadingTicket}
                  data-testid="first-run-ticket-refresh"
                  className={`apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium border tabular-nums transition-colors disabled:opacity-60 ${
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

          <div className="flex flex-col items-center gap-2 w-full max-w-xs">
            <div
              className="w-full text-center px-3 py-1.5 rounded-full font-mono text-xs tabular-nums truncate select-all"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: shouldFetchTicket && !hasValidTicket && ticketError
                  ? 'var(--status-danger-text)'
                  : shouldFetchTicket && !hasValidTicket
                    ? 'var(--text-secondary)'
                    : 'var(--text-primary)',
              }}
              title={currentUrl || undefined}
            >
              {shouldFetchTicket && !hasValidTicket
                ? ticketError
                  ? t('pairing.ticketError')
                  : t('pairing.ticketLoading')
                : baseUrl || t('pairing.detectingAddress')}
            </div>

            {useMdns && fallbackIpPort && (
              <p className="text-[11px] text-ab-textSecondary tabular-nums text-center">
                {t('pairing.fallbackIp')}{' '}
                <span dir="ltr" className="font-mono inline-block">
                  {fallbackIpPort}
                </span>
              </p>
            )}

            <button
              type="button"
              onClick={handleCopy}
              disabled={!currentUrl}
              className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs rounded-full"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                  <span style={{ color: 'var(--status-success-text)' }}>{t('common.copied')}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('common.copyLink')}</span>
                </>
              )}
            </button>
          </div>

          {serverInfo && serverInfo.allIps.length > 1 && (
            <div className="w-full max-w-xs flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <Wifi className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <label htmlFor="first-run-ip-select" className="sr-only">
                {t('pairing.networkIpLabel')}
              </label>
              <select
                id="first-run-ip-select"
                value={activeIp}
                onChange={(e) => {
                  setSelectedIp(e.target.value);
                  setAddressModeOverride('ip');
                }}
                className="ab-input h-8 px-2.5 py-1 text-xs font-mono tabular-nums"
              >
                {serverInfo.allIps.map((ip) => (
                  <option key={ip.address} value={ip.address}>
                    {formatNetworkIpOptionLabel(ip)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Right Column: Heading, 3-Step Checklist & Skip Toggle */}
        <div className="md:col-span-7 flex flex-col justify-between gap-5">
          <div className="space-y-1.5">
            <h1 className="font-display text-xl sm:text-2xl font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('pairing.heading')}
            </h1>
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              {t('pairing.subheading')}
            </p>
          </div>

          <ol className="space-y-3">
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                1
              </span>
              <span className="text-sm pt-0.5" style={{ color: 'var(--text-primary)' }}>
                {t('pairing.step1Desc')}
              </span>
            </li>
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                2
              </span>
              <span className="text-sm pt-0.5" style={{ color: 'var(--text-primary)' }}>
                {t('pairing.step2Desc')}
              </span>
            </li>
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                3
              </span>
              <div className="flex items-center gap-2.5 pt-1">
                <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
                  <span
                    className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75"
                    style={{ background: 'var(--accent)' }}
                  />
                  <span
                    className="relative inline-flex rounded-full h-2.5 w-2.5"
                    style={{ background: 'var(--accent)' }}
                  />
                </span>
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {t('pairing.step3Desc')}
                </span>
              </div>
            </li>
          </ol>

          <div className="pt-1">
            <button
              type="button"
              onClick={onSkipToDropzone}
              className="apple-press inline-flex items-center gap-1.5 text-xs font-medium underline underline-offset-4 transition-colors"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{t('pairing.skipToDropzone')}</span>
              <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
