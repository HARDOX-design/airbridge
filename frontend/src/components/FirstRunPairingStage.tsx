import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowRight, Check, Copy } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { usePairingState } from '../hooks/usePairingState';
import { copyToClipboard } from '../utils/clipboard';
import {
  PairingAddressModeToggle,
  PairingIpSelector,
  PairingQrFrame,
  PairingTicketRefreshButton,
} from './PairingControls';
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

  const isHost = Boolean(serverInfo?.isHost);
  const shouldFetchTicket = officeSecurityEnabled && isHost;
  const {
    loadingTicket,
    ticketStatus,
    ticketError,
    autoRefreshCount,
    refreshJoinTicket,
    selectIp,
    setAddressMode,
    hasMdns,
    useMdns,
    activeIp,
    fallbackIpPort,
    baseUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    ticketButtonLabel,
  } = usePairingState({
    serverInfo,
    enabled: shouldFetchTicket,
    resetKey: officePin,
  });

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
          <PairingQrFrame
            variant="stage"
            isPending={shouldFetchTicket && !hasValidTicket}
            error={ticketError}
            onRetry={refreshJoinTicket}
            errorTestId="first-run-qr-error"
            loadingTestId="first-run-qr-loading"
            autoRefreshCount={autoRefreshCount}
            autoRefreshTestId="first-run-qr-autorefresh-status"
          >
            <QRCodeSVG
              value={currentUrl || 'http://localhost:5050'}
              size={160}
              level="H"
              marginSize={2}
              title={qrLabel}
              aria-label={qrLabel}
            />
          </PairingQrFrame>

          {officeSecurityEnabled && (officePin || isHost) && (
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {officePin && (
                <span className="inline-flex items-center px-2.5 py-1 rounded-full ab-badge-success text-xs font-mono font-semibold tabular-nums">
                  {t('pairing.roomPin', { pin: officePin })}
                </span>
              )}
              {isHost && (
                <PairingTicketRefreshButton
                  loading={loadingTicket}
                  status={ticketStatus}
                  label={ticketButtonLabel}
                  onRefresh={refreshJoinTicket}
                  testId="first-run-ticket-refresh"
                  variant="stage"
                />
              )}
            </div>
          )}

          {hasMdns && (
            <PairingAddressModeToggle
              useMdns={useMdns}
              onSelectAddressMode={setAddressMode}
            />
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

          {serverInfo && (
            <PairingIpSelector
              allIps={serverInfo.allIps}
              activeIp={activeIp}
              onSelectIp={selectIp}
              variant="stage"
              selectId="first-run-ip-select"
            />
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
              className="apple-press ab-target-min py-1 gap-1.5 text-xs font-medium underline underline-offset-4 transition-colors"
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
