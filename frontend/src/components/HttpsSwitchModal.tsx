import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { buildPairingBaseUrl } from '../utils/pairing';
import { serverUrl } from '../utils/serverUrl';
import {
  HTTPS_PROBE_DEFAULT_TIMEOUT_MS,
  probeHttpsReachability,
  type HttpsReachabilityStatus,
} from '../utils/tlsTrust';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { TlsTrustGuidePanel } from './TlsTrustGuidePanel';
import { useTranslation } from '../i18n';

export interface HttpsSwitchModalProps {
  isOpen: boolean;
  httpsSwitchUrl: string;
  serverInfo?: ServerInfo | null;
  probeTimeoutMs?: number;
  probeFetchImpl?: typeof fetch;
  onConfirmSwitch: () => boolean | void;
  onClose: () => void;
}

export const HttpsSwitchModal: React.FC<HttpsSwitchModalProps> = ({
  isOpen,
  httpsSwitchUrl,
  serverInfo,
  probeTimeoutMs = HTTPS_PROBE_DEFAULT_TIMEOUT_MS,
  probeFetchImpl,
  onConfirmSwitch,
  onClose,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const descId = useId();
  const [probeStatus, setProbeStatus] = useState<HttpsReachabilityStatus>('idle');
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeSeqRef = useRef(0);

  const cancelInFlightProbe = useCallback(() => {
    probeSeqRef.current += 1;
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      cancelInFlightProbe();
    }
    return () => {
      cancelInFlightProbe();
    };
  }, [isOpen, cancelInFlightProbe]);

  const handleCheckHttps = useCallback(async () => {
    cancelInFlightProbe();
    const seq = probeSeqRef.current;
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeStatus('checking');

    const result = await probeHttpsReachability(httpsSwitchUrl, {
      timeoutMs: probeTimeoutMs,
      ...(probeFetchImpl ? { fetchImpl: probeFetchImpl } : {}),
      signal: controller.signal,
    });

    if (probeSeqRef.current !== seq) {
      return;
    }
    probeAbortRef.current = null;
    if (result.aborted) {
      setProbeStatus('idle');
      return;
    }
    setProbeStatus(result.status);
  }, [cancelInFlightProbe, httpsSwitchUrl, probeFetchImpl, probeTimeoutMs]);

  const handleConfirm = useCallback(() => {
    cancelInFlightProbe();
    const result = onConfirmSwitch();
    if (result !== false) {
      onClose();
    }
  }, [cancelInFlightProbe, onConfirmSwitch, onClose]);

  const certDownloadHref = useMemo(() => serverUrl('/api/office/tls-cert'), []);
  const profileDownloadHref = useMemo(
    () => serverUrl('/api/office/tls-cert?format=mobileconfig'),
    [],
  );
  const qrBaseUrl = useMemo(
    () => buildPairingBaseUrl(serverInfo, { protocol: 'http' }),
    [serverInfo],
  );

  const needsTrustAttention =
    probeStatus === 'untrusted_or_unreachable' || probeStatus === 'timeout';
  const isChecking = probeStatus === 'checking';

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      className="max-w-lg w-full p-5 sm:p-6 transition-colors"
    >
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
            style={{
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
              color: 'var(--accent)',
            }}
          >
            <Lock className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-base sm:text-lg font-bold leading-snug"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('fileTransfer.switchToHttpsConfirmTitle')}
            </h2>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="group apple-press w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-ab-textSecondary flex items-center justify-center transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <p
        id={descId}
        className="text-xs leading-relaxed mb-4"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('fileTransfer.switchToHttpsConfirmMessage')}
      </p>

      {/* HTTPS Reachability Check Panel */}
      <div
        data-testid="https-reachability-panel"
        className="p-3.5 rounded-xl border space-y-2.5 mb-3.5"
        style={{
          background: 'var(--surface-alt)',
          borderColor: 'var(--border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className="text-xs font-semibold leading-snug"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('httpsSwitch.checkConnectionBtn')}
          </span>
          <button
            type="button"
            data-testid="https-reachability-check-btn"
            onClick={() => void handleCheckHttps()}
            aria-busy={isChecking || undefined}
            className="ab-btn ab-btn-ghost ab-target-min px-3 py-1.5 min-h-[28px] rounded-lg text-xs font-semibold inline-flex items-center gap-1.5"
          >
            {isChecking ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {isChecking
                ? t('httpsSwitch.checking')
                : probeStatus === 'idle'
                  ? t('httpsSwitch.checkConnectionBtn')
                  : t('httpsSwitch.checkAgainBtn')}
            </span>
          </button>
        </div>

        <LiveStatusRegion
          politeness="polite"
          active={probeStatus !== 'idle'}
          data-testid="https-reachability-status"
        >
          {probeStatus === 'checking' && (
            <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {t('httpsSwitch.checking')}
            </p>
          )}

          {probeStatus === 'reachable' && (
            <div
              data-testid="https-reachability-pass"
              className="flex items-start gap-2 p-2.5 rounded-lg bg-emerald-500/12 dark:bg-emerald-400/15 border border-emerald-500/30 dark:border-emerald-400/30 text-emerald-800 dark:text-emerald-200 text-[11px]"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5 min-w-0">
                <p className="font-semibold">{t('httpsSwitch.checkPassedTitle')}</p>
                <p className="leading-snug">{t('httpsSwitch.checkPassedDesc')}</p>
              </div>
            </div>
          )}

          {probeStatus === 'untrusted_or_unreachable' && (
            <div
              data-testid="https-reachability-trust-needed"
              className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-500/12 dark:bg-amber-400/15 border border-amber-500/35 dark:border-amber-400/30 text-amber-900 dark:text-amber-200 text-[11px]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">{t('httpsSwitch.trustNeededTitle')}</p>
                <p className="leading-snug">{t('httpsSwitch.trustNeededDesc')}</p>
                <p className="text-[10px] leading-snug opacity-90">
                  {t('httpsSwitch.canStillSwitchNote')}
                </p>
              </div>
            </div>
          )}

          {probeStatus === 'timeout' && (
            <div
              data-testid="https-reachability-timeout"
              className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-500/12 dark:bg-amber-400/15 border border-amber-500/35 dark:border-amber-400/30 text-amber-900 dark:text-amber-200 text-[11px]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">{t('httpsSwitch.timeoutTitle')}</p>
                <p className="leading-snug">{t('httpsSwitch.timeoutDesc')}</p>
                <p className="text-[10px] leading-snug opacity-90">
                  {t('httpsSwitch.canStillSwitchNote')}
                </p>
              </div>
            </div>
          )}
        </LiveStatusRegion>

        {probeStatus === 'idle' && (
          <p className="text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
            {t('httpsSwitch.idleHint')}
          </p>
        )}
      </div>

      {/* Embedded OS-Aware Trust Setup Controls */}
      <div
        data-testid="https-switch-trust-section"
        data-highlighted={needsTrustAttention ? 'true' : 'false'}
        className={`p-3.5 rounded-xl border space-y-2.5 mb-5 transition-colors ${
          needsTrustAttention
            ? 'border-amber-500/50 dark:border-amber-400/45 bg-amber-500/[0.06] dark:bg-amber-400/[0.07]'
            : ''
        }`}
        style={
          needsTrustAttention
            ? undefined
            : {
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }
        }
      >
        <div className="flex items-center gap-1.5">
          <Shield
            className="w-3.5 h-3.5 shrink-0"
            style={{ color: needsTrustAttention ? 'var(--accent)' : 'var(--text-secondary)' }}
            aria-hidden="true"
          />
          <span
            className="text-xs font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('httpsSwitch.trustSectionTitle')}
          </span>
        </div>

        <TlsTrustGuidePanel
          certDownloadHref={certDownloadHref}
          profileDownloadHref={profileDownloadHref}
          qrBaseUrl={qrBaseUrl}
          testId="https-switch-trust-guide"
          installLinkTestId="https-switch-cert-download"
        />
      </div>

      {/* Actions - Switch to HTTPS is never blocked by probe state */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="ab-btn ab-btn-ghost px-4 py-2 rounded-xl text-xs font-semibold"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          data-testid="https-switch-confirm-btn"
          onClick={handleConfirm}
          className="ab-btn ab-btn-primary px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5"
        >
          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>
            {needsTrustAttention
              ? t('httpsSwitch.switchAnyway')
              : t('shareDownload.switchToHttps')}
          </span>
        </button>
      </div>
    </AccessibleModal>
  );
};
