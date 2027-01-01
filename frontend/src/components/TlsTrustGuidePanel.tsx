import React, { useId, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Download, QrCode } from 'lucide-react';
import {
  buildPhoneTlsCertInstallUrls,
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
  type TlsTrustPlatform,
} from '../utils/tlsTrust';
import { useTranslation } from '../i18n';

export interface TlsTrustGuidePanelProps {
  certDownloadHref: string;
  profileDownloadHref?: string;
  qrBaseUrl?: string | null;
  defaultPlatform?: TlsTrustPlatform;
  selectedPlatform?: TlsTrustPlatform;
  onSelectPlatform?: (platform: TlsTrustPlatform) => void;
  id?: string;
  testId?: string;
  installLinkTestId?: string;
  className?: string;
}

export const TlsTrustGuidePanel: React.FC<TlsTrustGuidePanelProps> = ({
  certDownloadHref,
  profileDownloadHref,
  qrBaseUrl,
  defaultPlatform,
  selectedPlatform: controlledPlatform,
  onSelectPlatform,
  id,
  testId = 'tls-trust-drawer',
  installLinkTestId = 'tls-trust-drawer-install-link',
  className = '',
}) => {
  const { t } = useTranslation();
  const qrPanelId = useId();
  const detectedPlatform = useMemo(() => detectTlsTrustPlatform(), []);
  const [uncontrolledPlatform, setUncontrolledPlatform] = useState<TlsTrustPlatform>(
    defaultPlatform ?? detectedPlatform,
  );
  const [showPhoneQr, setShowPhoneQr] = useState(() => detectedPlatform === 'desktop');

  const selectedPlatform = controlledPlatform ?? uncontrolledPlatform;
  const handleSelectPlatform = (platform: TlsTrustPlatform) => {
    if (onSelectPlatform) {
      onSelectPlatform(platform);
    } else {
      setUncontrolledPlatform(platform);
    }
  };

  const installTarget = useMemo(
    () => buildTlsCertInstallTarget(selectedPlatform, certDownloadHref, profileDownloadHref),
    [certDownloadHref, profileDownloadHref, selectedPlatform],
  );

  const phoneQrUrls = useMemo(
    () => buildPhoneTlsCertInstallUrls(qrBaseUrl),
    [qrBaseUrl],
  );

  const isPhoneTarget = selectedPlatform === 'ios' || selectedPlatform === 'android';
  const activeQrUrl =
    isPhoneTarget && phoneQrUrls
      ? selectedPlatform === 'ios'
        ? phoneQrUrls.profileUrl
        : phoneQrUrls.caCertUrl
      : null;

  const activeOsLabel =
    selectedPlatform === 'ios'
      ? t('tlsTrust.osIos')
      : selectedPlatform === 'android'
        ? t('tlsTrust.osAndroid')
        : t('tlsTrust.osDesktop');

  return (
    <div
      id={id}
      data-testid={testId}
      className={`space-y-2.5 text-start ${className}`.trim()}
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
                onClick={() => handleSelectPlatform(osKey)}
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

        <div className="flex flex-wrap items-center gap-1.5">
          {activeQrUrl && (
            <button
              type="button"
              data-testid="tls-trust-qr-toggle"
              aria-expanded={showPhoneQr}
              aria-controls={showPhoneQr ? qrPanelId : undefined}
              onClick={() => setShowPhoneQr((prev) => !prev)}
              className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[24px] rounded-lg text-[11px] inline-flex items-center gap-1"
            >
              <QrCode className="w-3 h-3" aria-hidden="true" />
              <span>{showPhoneQr ? t('tlsTrust.hidePhoneQr') : t('tlsTrust.showPhoneQr')}</span>
            </button>
          )}
          <a
            href={selectedPlatform === 'ios' ? installTarget.profileHref : installTarget.caCertHref}
            data-testid={installLinkTestId}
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
      </div>

      {activeQrUrl && showPhoneQr && (
        <div
          id={qrPanelId}
          data-testid="tls-trust-install-qr"
          className="flex flex-col sm:flex-row items-center gap-3 p-2.5 rounded-xl border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
          }}
        >
          <div className="bg-white p-2 rounded-lg border border-black/10 shrink-0">
            <QRCodeSVG
              value={activeQrUrl}
              size={112}
              level="M"
              marginSize={1}
              fgColor="#0F172A"
              bgColor="#FFFFFF"
              title={t('tlsTrust.phoneQrAriaLabel', { os: activeOsLabel, url: activeQrUrl })}
              aria-label={t('tlsTrust.phoneQrAriaLabel', { os: activeOsLabel, url: activeQrUrl })}
            />
          </div>
          <div className="min-w-0 flex-1 space-y-1 text-center sm:text-start">
            <p className="text-[11px] leading-snug font-medium" style={{ color: 'var(--text-primary)' }}>
              {selectedPlatform === 'ios'
                ? t('tlsTrust.phoneQrHintIos')
                : t('tlsTrust.phoneQrHintAndroid')}
            </p>
            <span
              dir="ltr"
              data-testid="tls-trust-install-qr-url"
              className="font-mono text-[10px] leading-snug break-all block"
              style={{ color: 'var(--text-secondary)' }}
            >
              {activeQrUrl}
            </span>
          </div>
        </div>
      )}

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
  );
};
