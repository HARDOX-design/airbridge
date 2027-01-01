import React, { useState } from 'react';
import { m, useReducedMotion } from 'framer-motion';
import { QRCodeSVG } from 'qrcode.react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  RefreshCw,
  Shield,
} from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { useDisclosure } from '../hooks/useDisclosure';
import { usePairingState } from '../hooks/usePairingState';
import { useTabList } from '../hooks/useTabList';
import { SlidingIndicator } from './SlidingIndicator';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { buildPairingBaseUrl } from '../utils/pairing';
import { serverUrl } from '../utils/serverUrl';
import {
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
  type TlsTrustPlatform,
} from '../utils/tlsTrust';
import {
  PairingAddressModeToggle,
  PairingIpSelector,
  PairingProtocolToggle,
  PairingQrFrame,
  PairingTicketRefreshButton,
} from './PairingControls';
import { useTranslation } from '../i18n';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { AccessibleCopyButton } from './AccessibleCopyButton';
import { LiveStatusRegion } from './LiveStatusRegion';
import { TlsFingerprintCard } from './TlsFingerprintCard';

type PairingMethodTab = 'qr' | 'code';
const PAIRING_METHOD_TABS: readonly PairingMethodTab[] = ['qr', 'code'];

interface FirstRunPairingStageProps {
  serverInfo: ServerInfo | null;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  onSkipToDropzone: () => void;
  onOpenDiagnostics?: () => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const FirstRunPairingStage: React.FC<FirstRunPairingStageProps> = ({
  serverInfo,
  officeSecurityEnabled = false,
  officePin = '',
  onSkipToDropzone,
  onOpenDiagnostics,
  showToast,
}) => {
  const { t } = useTranslation();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [activeTab, setActiveTab] = useState<PairingMethodTab>('qr');
  const [recoveryTrustPlatform, setRecoveryTrustPlatform] = useState<TlsTrustPlatform>(() =>
    detectTlsTrustPlatform(),
  );
  const {
    isOpen: isRecoveryOpen,
    getTriggerProps: getRecoveryTriggerProps,
    getPanelProps: getRecoveryPanelProps,
  } = useDisclosure({ defaultOpen: true });

  const isHost = Boolean(serverInfo?.isHost);
  const hasTlsCert = Boolean(serverInfo?.tlsFingerprint);
  const canUseQrJoinTickets = isCapabilitySupported(serverInfo?.capabilities, 'qrJoinTickets');
  const shouldFetchTicket = officeSecurityEnabled && isHost && canUseQrJoinTickets;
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

  const shouldAnnounceCopyLocally = !showToast;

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
                  {shouldFetchTicket && (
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
                  <AccessibleCopyButton
                    data-testid="first-run-qr-copy"
                    statusTestId="first-run-qr-copy-status"
                    text={linkToCopy}
                    disabled={!linkToCopy}
                    resetDelayMs={1800}
                    description={t('pairing.copyJoinLink')}
                    title={t('pairing.copyJoinLink')}
                    copiedStatusMessage={t('pairing.linkCopied')}
                    failedStatusMessage={t('pairing.linkCopyFailed')}
                    announceStatus={shouldAnnounceCopyLocally}
                    onCopied={() => showToast?.(t('pairing.linkCopied'), 'success')}
                    onCopyFailed={() => showToast?.(t('pairing.linkCopyFailed'), 'error')}
                    idleIcon={<Copy className="w-3 h-3" aria-hidden="true" />}
                    copiedIcon={<Check className="w-3 h-3" aria-hidden="true" />}
                    className="apple-press shrink-0 inline-flex items-center gap-1 h-7 px-2.5 rounded-full text-[11px] font-semibold transition-colors disabled:opacity-40"
                    style={{ background: 'var(--surface-alt)', color: 'var(--text-primary)' }}
                    copiedStyle={{ background: 'rgba(16, 185, 129, 0.14)', color: 'var(--status-success-text)' }}
                  />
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
                <AccessibleCopyButton
                  data-testid="first-run-code-copy"
                  statusTestId="first-run-code-copy-status"
                  text={linkToCopy}
                  disabled={!linkToCopy}
                  resetDelayMs={1800}
                  idleLabel={t('pairing.copyJoinLink')}
                  copiedLabel={t('common.copied')}
                  copiedStatusMessage={t('pairing.linkCopied')}
                  failedStatusMessage={t('pairing.linkCopyFailed')}
                  announceStatus={shouldAnnounceCopyLocally}
                  onCopied={() => showToast?.(t('pairing.linkCopied'), 'success')}
                  onCopyFailed={() => showToast?.(t('pairing.linkCopyFailed'), 'error')}
                  idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                  copiedIcon={
                    <Check
                      className="w-3.5 h-3.5"
                      style={{ color: 'var(--status-success-text)' }}
                      aria-hidden="true"
                    />
                  }
                  copiedLabelStyle={{ color: 'var(--status-success-text)' }}
                  className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs rounded-full"
                />
              )}
            </div>
          )}

          {/* TLS SHA-256 Fingerprint, Cert Download & Trust Setup (available even on default HTTP pairing) */}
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
              onCopied={() => showToast?.(t('officeSecurity.tlsFingerprintCopied'), 'success')}
              announceCopyStatus={shouldAnnounceCopyLocally}
            />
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

                {/* Tile 2: TLS Certificate (OS-aware with selectable target device OS) */}
                {hasTlsCert ? (
                  (() => {
                    const trustTarget = buildTlsCertInstallTarget(
                      recoveryTrustPlatform,
                      serverUrl('/api/office/tls-cert'),
                      serverUrl('/api/office/tls-cert?format=mobileconfig'),
                    );
                    const tileTitle =
                      trustTarget.platform === 'ios'
                        ? t('tlsTrust.installIosProfileBtn')
                        : trustTarget.platform === 'android'
                          ? t('tlsTrust.installAndroidCaBtn')
                          : t('pairing.troubleTlsTitle');
                    const tileDesc =
                      trustTarget.platform === 'ios'
                        ? t('tlsTrust.iosRecoveryDesc')
                        : trustTarget.platform === 'android'
                          ? t('tlsTrust.androidRecoveryDesc')
                          : t('pairing.troubleTlsDesc');
                    return (
                      <div
                        className="flex flex-col justify-between gap-2.5 p-3 rounded-lg border text-start transition-colors hover:border-[#94A3B8] dark:hover:border-[#3F3F46]"
                        style={{
                          background: 'var(--surface)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        <a
                          href={trustTarget.href}
                          data-testid="first-run-tls-install-link"
                          className="apple-press flex items-start gap-3 text-start group rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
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
                              {tileTitle}
                            </div>
                            <p className="text-[11px] text-ab-textSecondary leading-snug">
                              {tileDesc}
                            </p>
                          </div>
                        </a>

                        <div
                          className="flex flex-wrap items-center gap-1 pt-2 border-t"
                          style={{ borderColor: 'var(--border)' }}
                          role="group"
                          aria-label={t('tlsTrust.targetDeviceLabel')}
                        >
                          {(['ios', 'android', 'desktop'] as const).map((osKey) => {
                            const isSelected = recoveryTrustPlatform === osKey;
                            const osLabel =
                              osKey === 'ios'
                                ? t('tlsTrust.osIos')
                                : osKey === 'android'
                                  ? t('tlsTrust.osAndroid')
                                  : t('tlsTrust.osDesktop');
                            return (
                              <button
                                key={osKey}
                                type="button"
                                data-testid={`first-run-recovery-os-${osKey}`}
                                aria-pressed={isSelected}
                                onClick={() => setRecoveryTrustPlatform(osKey)}
                                className={`px-2 py-0.5 min-h-[24px] rounded-md text-[11px] font-medium border transition-colors ${
                                  isSelected
                                    ? 'bg-blue-500/15 dark:bg-blue-400/20 text-blue-700 dark:text-blue-300 border-blue-500/35 dark:border-blue-400/35'
                                    : 'border-transparent hover:border-black/10 dark:hover:border-white/10'
                                }`}
                                style={
                                  isSelected
                                    ? undefined
                                    : { color: 'var(--text-secondary)', background: 'var(--surface-alt)' }
                                }
                              >
                                {osLabel}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()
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
