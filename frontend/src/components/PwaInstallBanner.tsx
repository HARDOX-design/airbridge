import React, { useCallback, useState } from 'react';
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

export interface PwaInstallBannerProps {
  mode: Exclude<PwaInstallBannerMode, 'hidden'>;
  isMobile: boolean;
  onInstall: () => void;
  onDismiss: () => void;
  capabilities?: ServerCapabilities | null;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: ShortcutTokenMinter;
}

export const PwaInstallBanner: React.FC<PwaInstallBannerProps> = ({
  mode,
  isMobile,
  onInstall,
  onDismiss,
  capabilities,
  shortcutEndpointUrl,
  onMintShortcutToken,
}) => {
  const { t } = useTranslation();
  const [isShortcutGuideOpen, setIsShortcutGuideOpen] = useState(false);

  const supportsShortcutShare = isCapabilitySupported(
    capabilities,
    'iosShortcutShare',
  );

  const handleToggleShortcutGuide = useCallback(() => {
    setIsShortcutGuideOpen((prev) => !prev);
  }, []);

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
          {mode === 'ios-safari' && supportsShortcutShare && (
            <button
              type="button"
              data-ios-shortcut-toggle="true"
              aria-expanded={isShortcutGuideOpen}
              aria-controls="ios-shortcut-guide-panel"
              onClick={handleToggleShortcutGuide}
              className="ab-btn ab-btn-secondary text-xs h-8 px-2.5 shrink-0 inline-flex items-center gap-1.5"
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

      {mode === 'ios-safari' && supportsShortcutShare && isShortcutGuideOpen && (
        <div
          id="ios-shortcut-guide-panel"
          data-ios-shortcut-guide="true"
          className="pt-3 border-t"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <IosShortcutGuide
            capabilities={capabilities}
            shortcutEndpointUrl={shortcutEndpointUrl}
            onMintShortcutToken={onMintShortcutToken}
            autoMint={true}
            showHeader={true}
          />
        </div>
      )}
    </div>
  );
};
