import React, { useState } from 'react';
import { Download, Share, Sparkles, X } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import {
  getPwaInstallBannerSubtitleKey,
  type PwaInstallBannerMode,
} from '../utils/pwaInstall.ts';
import {
  isCapabilitySupported,
  type ServerCapabilities,
} from '../utils/serverCapabilities.ts';
import {
  IosShortcutGuide,
  type ShortcutTokenMinter,
} from './IosShortcutGuide.tsx';
import { LiveStatusRegion } from './LiveStatusRegion.tsx';

export interface PwaInstallBannerProps {
  mode: Exclude<PwaInstallBannerMode, 'hidden'>;
  isMobile: boolean;
  capabilities?: ServerCapabilities | null;
  onInstall: () => void;
  onDismiss: () => void;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: ShortcutTokenMinter;
}

export const PwaInstallBanner: React.FC<PwaInstallBannerProps> = ({
  mode,
  isMobile,
  capabilities,
  onInstall,
  onDismiss,
  shortcutEndpointUrl,
  onMintShortcutToken,
}) => {
  const { t } = useTranslation();
  const [isShortcutGuideOpen, setIsShortcutGuideOpen] = useState(false);
  const [tokenStatusAnnouncement, setTokenStatusAnnouncement] = useState('');
  const [tokenErrorAnnouncement, setTokenErrorAnnouncement] = useState('');

  const supportsShortcutShare =
    mode === 'ios-safari' && isCapabilitySupported(capabilities, 'iosShortcutShare');

  return (
    <div
      data-pwa-install-mode={mode}
      className="ab-card p-3.5 space-y-3"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-500 flex items-center justify-center shrink-0">
            {mode === 'ios-safari' ? (
              <Share className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Download className="w-4 h-4" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0">
            <h2 className="font-display text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {t('app.installBannerTitle')}
            </h2>
            <p
              className={mode === 'ios-safari' ? 'text-[11px] leading-snug' : 'text-[11px] truncate'}
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t(getPwaInstallBannerSubtitleKey(mode, { isMobile }))}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {mode === 'native' && (
            <button
              type="button"
              onClick={onInstall}
              className="ab-btn ab-btn-success text-xs h-8 px-3 shrink-0"
            >
              {t('app.installAction')}
            </button>
          )}
          {supportsShortcutShare && (
            <button
              type="button"
              data-ios-shortcut-toggle="true"
              aria-expanded={isShortcutGuideOpen}
              aria-controls="ios-shortcut-guide-panel"
              onClick={() => setIsShortcutGuideOpen((prev) => !prev)}
              className="ab-btn ab-btn-ghost text-xs h-8 px-2.5 shrink-0 inline-flex items-center gap-1.5"
            >
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('app.iosShortcutSetupAction')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('app.installDismissAria')}
            title={t('app.installDismissAria')}
            className="w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {supportsShortcutShare && (
        <>
          <LiveStatusRegion
            politeness="polite"
            visuallyHidden
            active={Boolean(tokenStatusAnnouncement)}
            data-testid="ios-shortcut-token-status"
          >
            {tokenStatusAnnouncement}
          </LiveStatusRegion>
          <LiveStatusRegion
            politeness="assertive"
            visuallyHidden
            active={Boolean(tokenErrorAnnouncement)}
            data-testid="ios-shortcut-token-error"
          >
            {tokenErrorAnnouncement}
          </LiveStatusRegion>
        </>
      )}

      {supportsShortcutShare && isShortcutGuideOpen && (
        <div
          id="ios-shortcut-guide-panel"
          data-ios-shortcut-guide="true"
          className="pt-3 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          <IosShortcutGuide
            capabilities={capabilities}
            shortcutEndpointUrl={shortcutEndpointUrl}
            onMintShortcutToken={onMintShortcutToken}
            autoMint={true}
            showHeader={true}
            onStatusAnnouncement={setTokenStatusAnnouncement}
            onErrorAnnouncement={setTokenErrorAnnouncement}
          />
        </div>
      )}
    </div>
  );
};
