import React, { useCallback, useState } from 'react';
import { Check, Copy, Download, RefreshCw, Share, Sparkles, X } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import { getAuthHeaders } from '../utils/device.ts';
import { serverUrl } from '../utils/serverUrl.ts';
import {
  getPwaInstallBannerSubtitleKey,
  type PwaInstallBannerMode,
} from '../utils/pwaInstall.ts';

export interface PwaInstallBannerProps {
  mode: Exclude<PwaInstallBannerMode, 'hidden'>;
  isMobile: boolean;
  onInstall: () => void;
  onDismiss: () => void;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: () => Promise<{ token: string; expiresInMs?: number }>;
}

async function defaultMintShortcutToken(): Promise<{ token: string; expiresInMs?: number }> {
  const res = await fetch(serverUrl('/api/shortcut-token'), {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.token || typeof data.token !== 'string') {
    throw new Error('Missing shortcut token');
  }
  return {
    token: data.token,
    expiresInMs: typeof data.expiresInMs === 'number' ? data.expiresInMs : undefined,
  };
}

export const PwaInstallBanner: React.FC<PwaInstallBannerProps> = ({
  mode,
  isMobile,
  onInstall,
  onDismiss,
  shortcutEndpointUrl,
  onMintShortcutToken = defaultMintShortcutToken,
}) => {
  const { t } = useTranslation();
  const [isShortcutGuideOpen, setIsShortcutGuideOpen] = useState(false);
  const [shortcutToken, setShortcutToken] = useState<string>('');
  const [isMintingToken, setIsMintingToken] = useState(false);
  const [tokenError, setTokenError] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'token' | null>(null);

  const mintToken = useCallback(async () => {
    setIsMintingToken(true);
    setTokenError(false);
    try {
      const result = await onMintShortcutToken();
      if (result?.token) {
        setShortcutToken(result.token);
      } else {
        setTokenError(true);
      }
    } catch {
      setTokenError(true);
    } finally {
      setIsMintingToken(false);
    }
  }, [onMintShortcutToken]);

  const handleToggleShortcutGuide = useCallback(() => {
    setIsShortcutGuideOpen((prev) => {
      const next = !prev;
      if (next && !shortcutToken && !isMintingToken) {
        void mintToken();
      }
      return next;
    });
  }, [shortcutToken, isMintingToken, mintToken]);

  const handleCopyText = useCallback(async (field: 'url' | 'token', value: string) => {
    if (!value) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = value;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((current) => (current === field ? null : current));
      }, 2000);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  }, []);

  const resolvedEndpointUrl =
    shortcutEndpointUrl ||
    (typeof window !== 'undefined'
      ? new URL(serverUrl('/api/shortcut-share'), window.location.origin).toString()
      : '/api/shortcut-share');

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
          {mode === 'ios-safari' && (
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

      {mode === 'ios-safari' && isShortcutGuideOpen && (
        <div
          id="ios-shortcut-guide-panel"
          data-ios-shortcut-guide="true"
          className="pt-3 border-t space-y-2.5 text-xs"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <h3 className="font-display font-bold text-xs" style={{ color: 'var(--text-primary)' }}>
              {t('app.iosShortcutGuideTitle')}
            </h3>
            <p className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              {t('app.iosShortcutGuideSubtitle')}
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))' }}>
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                  {t('app.iosShortcutUrlLabel')}
                </div>
                <code className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-primary)' }}>
                  {resolvedEndpointUrl}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyText('url', resolvedEndpointUrl)}
                className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
              >
                {copiedField === 'url' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{t(copiedField === 'url' ? 'common.copied' : 'common.copy')}</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))' }}>
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                  {t('app.iosShortcutTokenLabel')}
                </div>
                <code className="block text-[11px] font-mono truncate" style={{ color: tokenError ? 'var(--text-danger, #dc2626)' : 'var(--text-primary)' }}>
                  {isMintingToken
                    ? t('app.iosShortcutTokenLoading')
                    : tokenError
                      ? t('app.iosShortcutTokenError')
                      : shortcutToken}
                </code>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {tokenError ? (
                  <button
                    type="button"
                    onClick={() => void mintToken()}
                    disabled={isMintingToken}
                    className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0"
                  >
                    {t('common.retry')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopyText('token', shortcutToken)}
                      disabled={!shortcutToken || isMintingToken}
                      className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
                    >
                      {copiedField === 'token' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>{t(copiedField === 'token' ? 'common.copied' : 'common.copy')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void mintToken()}
                      disabled={isMintingToken}
                      aria-label={t('common.refresh')}
                      title={t('common.refresh')}
                      className="w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isMintingToken ? 'animate-spin' : ''}`} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          <ol className="list-decimal list-inside space-y-1 text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
            <li>{t('app.iosShortcutStep1')}</li>
            <li>{t('app.iosShortcutStep2')}</li>
            <li>{t('app.iosShortcutStep3')}</li>
          </ol>
        </div>
      )}
    </div>
  );
};
