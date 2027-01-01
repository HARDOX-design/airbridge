import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, RefreshCw, Share, Sparkles, X } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import { useFocusTransition } from '../hooks/useFocusTransition.ts';
import { getAsyncActionControlState } from '../utils/aria.ts';
import { getAuthHeaders } from '../utils/device.ts';
import { serverUrl } from '../utils/serverUrl.ts';
import {
  getPwaInstallBannerSubtitleKey,
  type PwaInstallBannerMode,
} from '../utils/pwaInstall.ts';
import {
  isCapabilitySupported,
  type ServerCapabilities,
} from '../utils/serverCapabilities.ts';
import { AccessibleCopyButton } from './AccessibleCopyButton.tsx';
import { LiveStatusRegion } from './LiveStatusRegion.tsx';

export interface PwaInstallBannerProps {
  mode: Exclude<PwaInstallBannerMode, 'hidden'>;
  isMobile: boolean;
  capabilities?: ServerCapabilities | null;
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
  capabilities,
  onInstall,
  onDismiss,
  shortcutEndpointUrl,
  onMintShortcutToken = defaultMintShortcutToken,
}) => {
  const { t } = useTranslation();
  const { scheduleFocus } = useFocusTransition();
  const supportsShortcutShare =
    mode === 'ios-safari' && isCapabilitySupported(capabilities, 'iosShortcutShare');
  const [isShortcutGuideOpen, setIsShortcutGuideOpen] = useState(false);
  const [shortcutToken, setShortcutToken] = useState<string>('');
  const [isMintingToken, setIsMintingToken] = useState(false);
  const [tokenError, setTokenError] = useState(false);
  const [tokenStatusAnnouncement, setTokenStatusAnnouncement] = useState('');
  const [tokenErrorAnnouncement, setTokenErrorAnnouncement] = useState('');

  const mountedRef = useRef(true);
  const isMintingRef = useRef(false);
  const pendingFocusAfterRetryRef = useRef(false);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const tokenCopyButtonRef = useRef<HTMLButtonElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!pendingFocusAfterRetryRef.current || tokenError || isMintingToken || !shortcutToken) {
      return;
    }
    pendingFocusAfterRetryRef.current = false;
    scheduleFocus(() => tokenCopyButtonRef.current, {
      fallback: () => refreshButtonRef.current,
    });
  }, [isMintingToken, scheduleFocus, shortcutToken, tokenError]);

  const tokenActionState = getAsyncActionControlState(false, isMintingToken);

  const mintToken = useCallback(async () => {
    if (isMintingRef.current) return;
    isMintingRef.current = true;
    setIsMintingToken(true);
    setTokenErrorAnnouncement('');
    setTokenStatusAnnouncement(t('app.iosShortcutTokenLoading'));
    try {
      const result = await onMintShortcutToken();
      if (!mountedRef.current) return;
      if (result?.token) {
        pendingFocusAfterRetryRef.current =
          typeof document !== 'undefined' &&
          retryButtonRef.current !== null &&
          document.activeElement === retryButtonRef.current;
        setShortcutToken(result.token);
        setTokenError(false);
        setTokenErrorAnnouncement('');
        setTokenStatusAnnouncement(t('app.iosShortcutTokenReady'));
      } else {
        pendingFocusAfterRetryRef.current = false;
        setTokenError(true);
        setTokenStatusAnnouncement('');
        setTokenErrorAnnouncement(t('app.iosShortcutTokenError'));
      }
    } catch {
      if (!mountedRef.current) return;
      pendingFocusAfterRetryRef.current = false;
      setTokenError(true);
      setTokenStatusAnnouncement('');
      setTokenErrorAnnouncement(t('app.iosShortcutTokenError'));
    } finally {
      isMintingRef.current = false;
      if (mountedRef.current) {
        setIsMintingToken(false);
      }
    }
  }, [onMintShortcutToken, t]);

  const handleToggleShortcutGuide = useCallback(() => {
    setIsShortcutGuideOpen((prev) => {
      const next = !prev;
      if (next && !shortcutToken && !isMintingRef.current) {
        void mintToken();
      }
      return next;
    });
  }, [shortcutToken, mintToken]);

  const handleMintTokenAction = useCallback(() => {
    if (!tokenActionState.isInteractive) return;
    void mintToken();
  }, [mintToken, tokenActionState.isInteractive]);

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
          {supportsShortcutShare && (
            <button
              type="button"
              data-ios-shortcut-toggle="true"
              aria-expanded={isShortcutGuideOpen}
              aria-controls="ios-shortcut-guide-panel"
              onClick={handleToggleShortcutGuide}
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
          className="pt-3 border-t space-y-2.5 text-xs"
          style={{ borderColor: 'var(--border)' }}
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
            <div
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-alt)' }}
            >
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                  {t('app.iosShortcutUrlLabel')}
                </div>
                <code className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-primary)' }}>
                  {resolvedEndpointUrl}
                </code>
              </div>
              <AccessibleCopyButton
                data-testid="ios-shortcut-copy-url"
                statusTestId="ios-shortcut-copy-url-status"
                text={resolvedEndpointUrl}
                idleLabel={t('app.iosShortcutCopyUrl')}
                copiedStatusMessage={t('app.iosShortcutUrlCopied')}
                idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                copiedIcon={
                  <Check
                    className="w-3.5 h-3.5"
                    style={{ color: 'var(--status-success-text)' }}
                    aria-hidden="true"
                  />
                }
                className="ab-btn ab-btn-ghost text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
              />
            </div>

            <div
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-alt)' }}
            >
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                  {t('app.iosShortcutTokenLabel')}
                </div>
                <code
                  className={`block text-[11px] font-mono ${tokenError && !isMintingToken ? 'break-words leading-snug' : 'truncate'}`}
                  style={{
                    color: tokenError && !isMintingToken ? 'var(--status-danger-text)' : 'var(--text-primary)',
                  }}
                >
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
                    ref={retryButtonRef}
                    type="button"
                    data-testid="ios-shortcut-retry-token"
                    onClick={handleMintTokenAction}
                    disabled={tokenActionState.disabled}
                    aria-disabled={tokenActionState['aria-disabled']}
                    aria-busy={tokenActionState['aria-busy']}
                    className={`ab-btn ab-btn-ghost text-[11px] h-8 px-2.5 shrink-0 ${tokenActionState.isBusyOnly ? 'opacity-60 cursor-wait' : ''}`}
                  >
                    {t('common.retry')}
                  </button>
                ) : (
                  <>
                    <AccessibleCopyButton
                      buttonRef={tokenCopyButtonRef}
                      data-testid="ios-shortcut-copy-token"
                      statusTestId="ios-shortcut-copy-token-status"
                      text={shortcutToken}
                      disabled={!shortcutToken || isMintingToken}
                      idleLabel={t('app.iosShortcutCopyToken')}
                      copiedStatusMessage={t('app.iosShortcutTokenCopied')}
                      idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                      copiedIcon={
                        <Check
                          className="w-3.5 h-3.5"
                          style={{ color: 'var(--status-success-text)' }}
                          aria-hidden="true"
                        />
                      }
                      className="ab-btn ab-btn-ghost text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
                    />
                    <button
                      ref={refreshButtonRef}
                      type="button"
                      data-testid="ios-shortcut-refresh-token"
                      onClick={handleMintTokenAction}
                      disabled={tokenActionState.disabled}
                      aria-disabled={tokenActionState['aria-disabled']}
                      aria-busy={tokenActionState['aria-busy']}
                      aria-label={t('common.refresh')}
                      title={t('common.refresh')}
                      className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10 ${tokenActionState.isBusyOnly ? 'opacity-60 cursor-wait' : ''}`}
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
