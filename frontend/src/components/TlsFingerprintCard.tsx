import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Anchor,
  Bell,
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  Compass,
  Copy,
  Download,
  Feather,
  Flame,
  Gem,
  Heart,
  KeyRound,
  Leaf,
  Lock,
  Moon,
  Shield,
  Star,
  Sun,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import {
  buildTlsVisualFingerprint,
  type TlsVisualColorToken,
  type TlsVisualIconKey,
} from '../utils/tlsVisualFingerprint';
import {
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
  type TlsTrustPlatform,
} from '../utils/tlsTrust';
import { useTranslation } from '../i18n';

const ICON_COMPONENTS: Record<TlsVisualIconKey, LucideIcon> = {
  shield: Shield,
  lock: Lock,
  key: KeyRound,
  compass: Compass,
  anchor: Anchor,
  flame: Flame,
  star: Star,
  heart: Heart,
  sun: Sun,
  moon: Moon,
  cloud: Cloud,
  zap: Zap,
  feather: Feather,
  gem: Gem,
  leaf: Leaf,
  bell: Bell,
};

const COLOR_TOKEN_CLASSES: Record<TlsVisualColorToken, string> = {
  blue: 'bg-blue-500/12 dark:bg-blue-400/15 text-blue-700 dark:text-blue-300 border-blue-500/25 dark:border-blue-400/25',
  emerald: 'bg-emerald-500/12 dark:bg-emerald-400/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25 dark:border-emerald-400/25',
  amber: 'bg-amber-500/15 dark:bg-amber-400/15 text-amber-800 dark:text-amber-300 border-amber-500/30 dark:border-amber-400/25',
  rose: 'bg-rose-500/12 dark:bg-rose-400/15 text-rose-700 dark:text-rose-300 border-rose-500/25 dark:border-rose-400/25',
  violet: 'bg-violet-500/12 dark:bg-violet-400/15 text-violet-700 dark:text-violet-300 border-violet-500/25 dark:border-violet-400/25',
  cyan: 'bg-cyan-500/12 dark:bg-cyan-400/15 text-cyan-800 dark:text-cyan-300 border-cyan-500/25 dark:border-cyan-400/25',
  orange: 'bg-orange-500/12 dark:bg-orange-400/15 text-orange-800 dark:text-orange-300 border-orange-500/25 dark:border-orange-400/25',
  teal: 'bg-teal-500/12 dark:bg-teal-400/15 text-teal-800 dark:text-teal-300 border-teal-500/25 dark:border-teal-400/25',
};

export interface TlsFingerprintCardProps {
  fingerprint?: string | null;
  label: string;
  certDownloadHref?: string;
  profileDownloadHref?: string;
  onCopy?: () => void | Promise<void>;
  copied?: boolean;
  onCopied?: () => void;
  defaultShowHex?: boolean;
  className?: string;
}

export const TlsFingerprintCard: React.FC<TlsFingerprintCardProps> = ({
  fingerprint,
  label,
  certDownloadHref,
  profileDownloadHref,
  onCopy,
  copied: controlledCopied,
  onCopied,
  defaultShowHex = false,
  className = '',
}) => {
  const { t } = useTranslation();
  const hexPanelId = useId();
  const trustPanelId = useId();
  const detectedPlatform = useMemo(() => detectTlsTrustPlatform(), []);
  const [showHex, setShowHex] = useState(defaultShowHex);
  const [showTrustSetup, setShowTrustSetup] = useState(false);
  const [selectedPlatform, setSelectedPlatform] = useState<TlsTrustPlatform>(detectedPlatform);
  const [internalCopied, setInternalCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const installTarget = useMemo(
    () =>
      certDownloadHref
        ? buildTlsCertInstallTarget(detectedPlatform, certDownloadHref, profileDownloadHref)
        : null,
    [certDownloadHref, detectedPlatform, profileDownloadHref],
  );

  const trimmedFingerprint = typeof fingerprint === 'string' ? fingerprint.trim() : '';
  const cells = useMemo(
    () => buildTlsVisualFingerprint(trimmedFingerprint),
    [trimmedFingerprint],
  );

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  if (!trimmedFingerprint || cells.length === 0) {
    return null;
  }

  const isCopied = controlledCopied !== undefined ? controlledCopied : internalCopied;

  const handleCopy = async () => {
    if (onCopy) {
      await onCopy();
      return;
    }
    const ok = await copyToClipboard(trimmedFingerprint);
    if (ok) {
      setInternalCopied(true);
      onCopied?.();
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setInternalCopied(false);
        copiedTimerRef.current = null;
      }, 2000);
    }
  };

  return (
    <div
      data-testid="tls-fingerprint-card"
      className={`p-3 rounded-xl border text-[11px] space-y-2.5 ${className}`.trim()}
      style={{
        background: 'var(--surface-alt)',
        borderColor: 'var(--border)',
      }}
    >
      {/* Header: Title + Cert Download + Copy */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="font-semibold text-xs leading-snug"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          {installTarget && (
            <a
              href={installTarget.href}
              data-testid="tls-cert-install-link"
              className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[24px] rounded-lg text-[11px] shrink-0 inline-flex items-center gap-1"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>
                {installTarget.isIosProfile
                  ? t('tlsTrust.installProfileShort')
                  : t('pairing.certDownload')}
              </span>
            </a>
          )}
          <button
            type="button"
            data-testid="tls-fingerprint-copy"
            onClick={() => void handleCopy()}
            aria-label={t('officeSecurity.copyTlsFingerprint')}
            className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[24px] rounded-lg text-[11px] shrink-0 inline-flex items-center gap-1"
          >
            {isCopied ? (
              <>
                <Check
                  className="w-3 h-3"
                  style={{ color: 'var(--status-success-text)' }}
                  aria-hidden="true"
                />
                <span style={{ color: 'var(--status-success-text)' }}>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" aria-hidden="true" />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Body: 4x4 Visual Grid + Compare Hint & Expand Toggle */}
      <div className="flex items-center gap-3">
        <div
          dir="ltr"
          role="img"
          aria-label={t('tlsFingerprint.visualGridAriaLabel')}
          data-testid="tls-fingerprint-grid"
          className="grid grid-cols-4 gap-1 p-1.5 rounded-lg border shrink-0"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
          }}
        >
          {cells.map((cell) => {
            const Icon = ICON_COMPONENTS[cell.icon];
            return (
              <span
                key={cell.index}
                data-testid="tls-fingerprint-cell"
                data-icon={cell.icon}
                data-color={cell.color}
                className={`w-6 h-6 rounded-md border flex items-center justify-center ${COLOR_TOKEN_CLASSES[cell.color]}`}
                aria-hidden="true"
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={2.2} aria-hidden="true" />
              </span>
            );
          })}
        </div>

        <div className="min-w-0 flex-1 space-y-2 text-start">
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {t('tlsFingerprint.compareHint')}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="tls-fingerprint-toggle"
              aria-expanded={showHex}
              aria-controls={showHex ? hexPanelId : undefined}
              onClick={() => setShowHex((prev) => !prev)}
              className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[24px] rounded-lg text-[11px] inline-flex items-center gap-1"
            >
              <span>{showHex ? t('tlsFingerprint.hideHex') : t('tlsFingerprint.showHex')}</span>
              {showHex ? (
                <ChevronUp className="w-3 h-3" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3 h-3" aria-hidden="true" />
              )}
            </button>
            {installTarget && (
              <button
                type="button"
                data-testid="tls-trust-drawer-toggle"
                aria-expanded={showTrustSetup}
                aria-controls={showTrustSetup ? trustPanelId : undefined}
                onClick={() => setShowTrustSetup((prev) => !prev)}
                className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[24px] rounded-lg text-[11px] inline-flex items-center gap-1"
              >
                <Shield className="w-3 h-3" aria-hidden="true" />
                <span>{showTrustSetup ? t('tlsTrust.hideGuide') : t('tlsTrust.setupGuide')}</span>
                {showTrustSetup ? (
                  <ChevronUp className="w-3 h-3" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-3 h-3" aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Expandable OS-Aware HTTPS Trust Setup Drawer */}
      {showTrustSetup && installTarget && (
        <div
          id={trustPanelId}
          data-testid="tls-trust-drawer"
          className="pt-2.5 border-t space-y-2.5 text-start"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1">
              {(['ios', 'android', 'desktop'] as const).map((osKey) => {
                const isSelected = selectedPlatform === osKey;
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
                    data-testid={`tls-trust-os-${osKey}`}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedPlatform(osKey)}
                    className={`px-2 py-1 min-h-[24px] rounded-lg text-[11px] font-medium border transition-colors ${
                      isSelected
                        ? 'bg-blue-500/15 dark:bg-blue-400/20 text-blue-700 dark:text-blue-300 border-blue-500/35 dark:border-blue-400/35'
                        : 'border-transparent hover:border-black/10 dark:hover:border-white/10'
                    }`}
                    style={
                      isSelected
                        ? undefined
                        : { color: 'var(--text-secondary)', background: 'var(--surface)' }
                    }
                  >
                    {osLabel}
                  </button>
                );
              })}
            </div>

            <a
              href={
                selectedPlatform === 'ios' ? installTarget.profileHref : installTarget.caCertHref
              }
              data-testid="tls-trust-drawer-install-link"
              className="ab-btn ab-btn-ghost ab-target-min px-2.5 py-1 min-h-[24px] rounded-lg text-[11px] font-semibold inline-flex items-center gap-1"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>
                {selectedPlatform === 'ios'
                  ? t('tlsTrust.installIosProfileBtn')
                  : selectedPlatform === 'android'
                    ? t('tlsTrust.installAndroidCaBtn')
                    : t('tlsTrust.installDesktopCaBtn')}
              </span>
            </a>
          </div>

          <ol
            className="list-decimal list-inside space-y-1 text-[11px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {selectedPlatform === 'ios' && (
              <>
                <li>{t('tlsTrust.iosStep1')}</li>
                <li>{t('tlsTrust.iosStep2')}</li>
                <li>{t('tlsTrust.iosStep3')}</li>
              </>
            )}
            {selectedPlatform === 'android' && (
              <>
                <li>{t('tlsTrust.androidStep1')}</li>
                <li>{t('tlsTrust.androidStep2')}</li>
                <li>{t('tlsTrust.androidStep3')}</li>
              </>
            )}
            {selectedPlatform === 'desktop' && (
              <>
                <li>{t('tlsTrust.desktopStep1')}</li>
                <li>{t('tlsTrust.desktopStep2')}</li>
              </>
            )}
          </ol>

          <p className="text-[10px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
            {t('tlsTrust.persistsAcrossIpChanges')}
          </p>
        </div>
      )}

      {/* Expandable Full Wrapped SHA-256 Digest */}
      {showHex && (
        <div
          id={hexPanelId}
          data-testid="tls-fingerprint-hex"
          className="pt-2 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          <span
            dir="ltr"
            className="font-mono text-[11px] leading-relaxed break-all block text-start select-all"
            style={{ color: 'var(--text-secondary)' }}
          >
            {trimmedFingerprint}
          </span>
        </div>
      )}
    </div>
  );
};
