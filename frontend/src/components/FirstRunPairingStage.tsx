import React, { useState } from 'react';
import { m, useReducedMotion } from 'framer-motion';
import { QRCodeSVG } from 'qrcode.react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Cable,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  RefreshCw,
  Shield,
  Wifi,
} from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import type { OnTheGoTab } from './OnTheGoModal';
import { useDisclosure } from '../hooks/useDisclosure';
import { usePairingState } from '../hooks/usePairingState';
import { useTabList } from '../hooks/useTabList';
import { SlidingIndicator } from './SlidingIndicator';
import { copyToClipboard } from '../utils/clipboard';
import { serverUrl } from '../utils/serverUrl';
import {
  PairingAddressModeToggle,
  PairingIpSelector,
  PairingProtocolToggle,
  PairingQrFrame,
  PairingTicketRefreshButton,
} from './PairingControls';
import { useTranslation } from '../i18n';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { LiveStatusRegion } from './LiveStatusRegion';

type PairingMethodTab = 'qr' | 'code';
const PAIRING_METHOD_TABS: readonly PairingMethodTab[] = ['qr', 'code'];

interface FirstRunPairingStageProps {
  serverInfo: ServerInfo | null;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  onSkipToDropzone: () => void;
  onOpenDiagnostics?: () => void;
  onOpenOnTheGo?: (tab?: OnTheGoTab) => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const FirstRunPairingStage: React.FC<FirstRunPairingStageProps> = ({
  serverInfo,
  officeSecurityEnabled = false,
  officePin = '',
  onSkipToDropzone,
  onOpenDiagnostics,
  onOpenOnTheGo,
  showToast,
}) => {
  const { t } = useTranslation();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [activeTab, setActiveTab] = useState<PairingMethodTab>('qr');
  const {
    isOpen: isRecoveryOpen,
    getTriggerProps: getRecoveryTriggerProps,
    getPanelProps: getRecoveryPanelProps,
  } = useDisclosure({ defaultOpen: true });
  const [copied, setCopied] = useState(false);

  const isHost = Boolean(serverInfo?.isHost);
  const hasTlsCert = Boolean(serverInfo?.tlsFingerprint);
  const shouldFetchTicket = officeSecurityEnabled && isHost;
  const {
    loadingTicket,
    ticketStatus,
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
    baseUrl,
    joinUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    ticketButtonLabel,
  } = usePairingState({
    serverInfo,
    enabled: shouldFetchTicket,
    codeEnabled: isHost,
    resetKey: officePin,
  });

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<PairingMethodTab>({
    tabs: PAIRING_METHOD_TABS,
    activeTab,
    onChange: setActiveTab,
    labelKey: 'pairing.methodAriaLabel',
    panelMode: 'per-tab',
  });

  const linkToCopy = activeTab === 'code' ? (joinUrl || baseUrl) : currentUrl;

  useStatusAnnouncement(
    isHost && activeTab === 'code' && codeError ? t('pairing.codeError') : null,
    'assertive'
  );
  useStatusAnnouncement(
    isHost && activeTab === 'code' && !codeError && !hasValidCode ? t('pairing.codeLoading') : null,
    'polite'
  );

  const handleCopy = async () => {
    if (!linkToCopy) return;
    const success = await copyToClipboard(linkToCopy);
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
      className="ab-card relative p-5 sm:p-7 transition-colors"
    >
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 sm:gap-7 items-stretch">
        {/* Left Column: Tabbed Pairing Card (Scan QR / 6-Digit Code), Protocol & Copy Controls */}
        <div className="md:col-span-5 flex flex-col justify-between gap-3.5">
          {/* Two-tab Segmented Control */}
          {isHost && (
            <div
              {...getTabListProps()}
              className="relative grid grid-cols-2 p-1 rounded-xl border"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
              <SlidingIndicator
                activeKey={activeTab}
                className="rounded-lg bg-[var(--accent)] shadow-sm"
                stiffness={500}
                damping={36}
              />
              <button
                {...getTabProps('qr')}
                data-sliding-active={activeTab === 'qr' ? 'true' : undefined}
                className={`apple-press ab-target-min relative z-10 py-1.5 px-3 rounded-lg text-xs transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
                  activeTab === 'qr'
                    ? 'font-semibold text-[var(--accent-on)]'
                    : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                {t('pairing.tabScanQr')}
              </button>
              <button
                {...getTabProps('code')}
                data-sliding-active={activeTab === 'code' ? 'true' : undefined}
                className={`apple-press ab-target-min relative z-10 py-1.5 px-3 rounded-lg text-xs transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
                  activeTab === 'code'
                    ? 'font-semibold text-[var(--accent-on)]'
                    : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                {t('pairing.tabSixDigitCode')}
              </button>
            </div>
          )}

          {/* Tab Panel: Scan QR */}
          {(!isHost || activeTab === 'qr') && (
            <m.div
              key="pairing-tab-qr"
              {...(isHost ? getTabPanelProps('qr') : {})}
              initial={shouldReduceMotion ? false : { opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="flex-1 flex flex-col items-center justify-center gap-3 rounded-xl border px-4 py-5"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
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

              <div className="flex flex-col items-center gap-1.5 w-full max-w-xs">
                <div
                  className="w-full flex items-center gap-1 ps-3 pe-1 py-1 rounded-full border"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <span
                    className="flex-1 min-w-0 text-start font-mono text-[11px] tabular-nums truncate select-all"
                    style={{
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
                  </span>
                  <button
                    type="button"
                    onClick={handleCopy}
                    disabled={!linkToCopy}
                    aria-label={t('pairing.copyJoinLink')}
                    title={t('pairing.copyJoinLink')}
                    className="apple-press shrink-0 inline-flex items-center gap-1 h-7 px-2.5 rounded-full text-[11px] font-semibold transition-colors disabled:opacity-40"
                    style={
                      copied
                        ? { background: 'rgba(16, 185, 129, 0.14)', color: 'var(--status-success-text)' }
                        : { background: 'var(--surface-alt)', color: 'var(--text-primary)' }
                    }
                  >
                    {copied ? (
                      <>
                        <Check className="w-3 h-3" aria-hidden="true" />
                        <span>{t('common.copied')}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" aria-hidden="true" />
                        <span>{t('common.copy')}</span>
                      </>
                    )}
                  </button>
                </div>

                {useMdns && fallbackIpPort && (
                  <p className="text-[11px] text-ab-textSecondary tabular-nums text-center">
                    {t('pairing.fallbackIp')}{' '}
                    <span dir="ltr" className="font-mono inline-block">
                      {fallbackIpPort}
                    </span>
                  </p>
                )}
              </div>
            </m.div>
          )}

          {/* Tab Panel: 6-Digit Code */}
          {isHost && activeTab === 'code' && (
            <m.div
              key="pairing-tab-code"
              {...getTabPanelProps('code')}
              initial={shouldReduceMotion ? false : { opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              data-testid="first-run-code-panel"
              className="flex-1 flex flex-col items-center justify-center text-center rounded-xl border px-5 py-6"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
              {codeError ? (
                <div className="flex flex-col items-center gap-2.5 py-4">
                  <AlertCircle className="w-6 h-6 text-ab-statusDanger" aria-hidden="true" />
                  <p className="text-xs font-medium text-ab-statusDanger">
                    {t('pairing.codeError')}
                  </p>
                  <button
                    type="button"
                    onClick={() => void refreshPairingCode()}
                    className="ab-btn ab-btn-ghost h-8 px-3 text-xs rounded-full inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('pairing.ticketRetry')}</span>
                  </button>
                </div>
              ) : !hasValidCode ? (
                <div className="flex flex-col items-center gap-2.5 py-6">
                  <RefreshCw className="w-5 h-5 text-ab-accent animate-spin" aria-hidden="true" />
                  <p className="text-xs text-ab-textSecondary">
                    {t('pairing.codeLoading')}
                  </p>
                </div>
              ) : (
                <>
                  <div
                    dir="ltr"
                    data-testid="first-run-pairing-code"
                    className="font-mono tabular-nums text-4xl sm:text-[42px] font-bold tracking-[0.14em] leading-none mb-3.5 select-all"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {formattedPairingCode}
                  </div>

                  <button
                    type="button"
                    onClick={() => void refreshPairingCode()}
                    disabled={loadingCode}
                    data-testid="first-run-code-refresh"
                    aria-label={codeRefreshAriaLabel}
                    className="apple-press ab-target-min inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11px] font-medium tabular-nums mb-4 transition-colors disabled:opacity-60 text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white"
                    style={{
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <span>{codeCountdownLabel}</span>
                    <RefreshCw
                      className={`w-3 h-3 ${loadingCode ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                  </button>

                  <p className="text-xs text-ab-textSecondary leading-relaxed max-w-[270px] break-words">
                    {t('pairing.codeInstruction', { url: joinUrl || '/join' })}
                  </p>
                </>
              )}
            </m.div>
          )}

          <LiveStatusRegion
            politeness="polite"
            active={Boolean((!isHost || activeTab === 'qr') && ticketRotatedNotice)}
            data-testid="first-run-ticket-rotated-notice"
            className="text-[11px] font-medium text-center"
            style={{ color: 'var(--status-success-text)' }}
          >
            {t('pairing.ticketRotatedAfterUse')}
          </LiveStatusRegion>
          <LiveStatusRegion
            politeness="polite"
            active={Boolean(isHost && activeTab === 'code' && hasValidCode && !codeError && codeRotatedNotice)}
            data-testid="first-run-code-rotated-notice"
            className="text-[11px] font-medium text-center"
            style={{ color: 'var(--status-success-text)' }}
          >
            {t('pairing.codeRotatedAfterUse')}
          </LiveStatusRegion>

          {/* Bottom Controls: One calm centered toggle bar (Copy lives inline inside the URL bar on QR tab) */}
          {(hasHttps || hasMdns || (isHost && activeTab === 'code')) && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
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
              {isHost && activeTab === 'code' && (
                <button
                  type="button"
                  onClick={handleCopy}
                  disabled={!linkToCopy}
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
                      <span>{t('pairing.copyJoinLink')}</span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {/* TLS SHA-256 Fingerprint & Cert Download when HTTPS is selected */}
          {useHttps && serverInfo?.tlsFingerprint && (
            <div
              className="p-2.5 rounded-xl border flex items-center justify-between gap-2 text-[11px]"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
              <div className="min-w-0">
                <span className="font-semibold block" style={{ color: 'var(--text-primary)' }}>
                  {t('pairing.tlsFingerprint')}
                </span>
                <span
                  dir="ltr"
                  className="font-mono text-[10px] text-ab-textSecondary truncate block text-start"
                >
                  {serverInfo.tlsFingerprint}
                </span>
              </div>
              <a
                href={serverUrl('/api/office/tls-cert')}
                download="airbridge-local-cert.pem"
                className="ab-btn ab-btn-ghost ab-target-min px-2.5 py-1 rounded-lg text-[11px] shrink-0 inline-flex items-center gap-1"
              >
                <Download className="w-3 h-3" aria-hidden="true" />
                <span>{t('pairing.certDownload')}</span>
              </a>
            </div>
          )}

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

        {/* Right Column: Heading & Collapsible Guided Recovery Drawer */}
        <div className="md:col-span-7 flex flex-col justify-between gap-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5 min-w-0 flex-1">
              <h1
                className="font-display text-xl sm:text-2xl font-bold tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('pairing.heading')}
              </h1>
              <p className="text-sm leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t('pairing.subheading')}
              </p>
            </div>
            <button
              type="button"
              onClick={onSkipToDropzone}
              className="apple-press ab-target-min inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium shrink-0 transition-colors text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white"
            >
              <span>{t('pairing.skipToDropzone')}</span>
              <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
            </button>
          </div>

          {/* Collapsible Connection Trouble? Guided Recovery Drawer */}
          <div
            className="rounded-xl border p-4"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            <button
              {...getRecoveryTriggerProps()}
              data-testid="first-run-recovery-toggle"
              className="w-full flex items-center justify-between gap-2 text-start ab-target-min py-0.5 transition-colors"
            >
              <span
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('pairing.troubleHeading')}
              </span>
              {isRecoveryOpen ? (
                <ChevronUp className="w-4 h-4 text-ab-textSecondary shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-ab-textSecondary shrink-0" aria-hidden="true" />
              )}
            </button>

            {isRecoveryOpen && (
              <div
                {...getRecoveryPanelProps()}
                data-testid="first-run-recovery-grid"
                className="mt-3.5 grid grid-cols-1 sm:grid-cols-2 gap-2.5"
              >
                {/* Tile 1: Run Diagnostics */}
                <button
                  type="button"
                  onClick={() => onOpenDiagnostics?.()}
                  disabled={!onOpenDiagnostics}
                  className="apple-press flex items-start gap-3 p-3 rounded-lg border text-start transition-colors group disabled:opacity-60 hover:border-[#94A3B8] dark:hover:border-[#3F3F46]"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <span
                    className="mt-0.5 w-7 h-7 rounded-md border flex items-center justify-center shrink-0 text-ab-textSecondary group-hover:text-[#0F172A] dark:group-hover:text-white transition-colors"
                    style={{
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div
                      className="text-xs font-semibold mb-0.5"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('pairing.troubleDiagnosticsTitle')}
                    </div>
                    <p className="text-[11px] text-ab-textSecondary leading-snug">
                      {t('pairing.troubleDiagnosticsDesc')}
                    </p>
                  </div>
                </button>

                {/* Tile 2: Hotspot Mode */}
                <button
                  type="button"
                  onClick={() => onOpenOnTheGo?.('hotspot')}
                  disabled={!onOpenOnTheGo}
                  className="apple-press flex items-start gap-3 p-3 rounded-lg border text-start transition-colors group disabled:opacity-60 hover:border-[#94A3B8] dark:hover:border-[#3F3F46]"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <span
                    className="mt-0.5 w-7 h-7 rounded-md border flex items-center justify-center shrink-0 text-ab-textSecondary group-hover:text-[#0F172A] dark:group-hover:text-white transition-colors"
                    style={{
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <Wifi className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div
                      className="text-xs font-semibold mb-0.5"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('pairing.troubleHotspotTitle')}
                    </div>
                    <p className="text-[11px] text-ab-textSecondary leading-snug">
                      {t('pairing.troubleHotspotDesc')}
                    </p>
                  </div>
                </button>

                {/* Tile 3: USB Cable */}
                <button
                  type="button"
                  onClick={() => onOpenOnTheGo?.('usb')}
                  disabled={!onOpenOnTheGo}
                  className="apple-press flex items-start gap-3 p-3 rounded-lg border text-start transition-colors group disabled:opacity-60 hover:border-[#94A3B8] dark:hover:border-[#3F3F46]"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <span
                    className="mt-0.5 w-7 h-7 rounded-md border flex items-center justify-center shrink-0 text-ab-textSecondary group-hover:text-[#0F172A] dark:group-hover:text-white transition-colors"
                    style={{
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <Cable className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div
                      className="text-xs font-semibold mb-0.5"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('pairing.troubleUsbTitle')}
                    </div>
                    <p className="text-[11px] text-ab-textSecondary leading-snug">
                      {t('pairing.troubleUsbDesc')}
                    </p>
                  </div>
                </button>

                {/* Tile 4: TLS Certificate (gated on local TLS certificate availability) */}
                {hasTlsCert ? (
                  <a
                    href={serverUrl('/api/office/tls-cert')}
                    download="airbridge-local-cert.pem"
                    className="apple-press flex items-start gap-3 p-3 rounded-lg border text-start transition-colors group hover:border-[#94A3B8] dark:hover:border-[#3F3F46]"
                    style={{
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <span
                      className="mt-0.5 w-7 h-7 rounded-md border flex items-center justify-center shrink-0 text-ab-textSecondary group-hover:text-[#0F172A] dark:group-hover:text-white transition-colors"
                      style={{
                        background: 'var(--surface-alt)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <Shield className="w-3.5 h-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <div
                        className="text-xs font-semibold mb-0.5"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {t('pairing.troubleTlsTitle')}
                      </div>
                      <p className="text-[11px] text-ab-textSecondary leading-snug">
                        {t('pairing.troubleTlsDesc')}
                      </p>
                    </div>
                  </a>
                ) : (
                  <div
                    data-testid="first-run-tls-unavailable"
                    className="flex items-start gap-3 p-3 rounded-lg border border-dashed text-start"
                    style={{
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <span
                      className="mt-0.5 w-7 h-7 rounded-md border flex items-center justify-center shrink-0 text-ab-textSecondary"
                      style={{
                        background: 'var(--surface-alt)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <Shield className="w-3.5 h-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <div
                        className="text-xs font-semibold mb-0.5"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {t('pairing.troubleTlsTitle')}
                      </div>
                      <p className="text-[11px] text-ab-textSecondary leading-snug">
                        {t('pairing.troubleTlsHttpNotice')}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
