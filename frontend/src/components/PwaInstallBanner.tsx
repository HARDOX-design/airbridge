import React from 'react';
import { Download, Share, X } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import {
  getPwaInstallBannerSubtitleKey,
  type PwaInstallBannerMode,
} from '../utils/pwaInstall.ts';

export interface PwaInstallBannerProps {
  mode: Exclude<PwaInstallBannerMode, 'hidden'>;
  isMobile: boolean;
  onInstall: () => void;
  onDismiss: () => void;
}

export const PwaInstallBanner: React.FC<PwaInstallBannerProps> = ({
  mode,
  isMobile,
  onInstall,
  onDismiss,
}) => {
  const { t } = useTranslation();

  return (
    <div
      data-pwa-install-mode={mode}
      className="ab-card p-3.5 flex items-center justify-between gap-3"
    >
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
  );
};
