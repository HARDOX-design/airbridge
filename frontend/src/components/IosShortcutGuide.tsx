import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, RefreshCw, Share } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import type { ServerCapabilities } from '../utils/serverCapabilities.ts';
import {
  SHORTCUT_TOKEN_HEADER_NAME,
  SHORTCUT_UPLOAD_FIELD_NAME,
  mintShortcutToken,
  resolveShortcutEndpointUrl,
} from '../utils/iosShortcut.ts';

export type ShortcutTokenMinter = () => Promise<{ token: string; expiresInMs?: number }>;

export interface IosShortcutGuideProps {
  capabilities?: ServerCapabilities | null;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: ShortcutTokenMinter;
  autoMint?: boolean;
  showHeader?: boolean;
  disabled?: boolean;
}

type CopyField = 'url' | 'header' | 'token' | 'field';

async function copyToClipboard(value: string): Promise<boolean> {
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
    if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      return true;
    }
  } catch {
    // Ignore clipboard failures in restricted environments
  }
  return false;
}

export const IosShortcutGuide: React.FC<IosShortcutGuideProps> = ({
  capabilities,
  shortcutEndpointUrl,
  onMintShortcutToken,
  autoMint = true,
  showHeader = true,
  disabled = false,
}) => {
  const { t } = useTranslation();
  const [shortcutToken, setShortcutToken] = useState<string>('');
  const [isMintingToken, setIsMintingToken] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [isUnavailable, setIsUnavailable] = useState(false);
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const hasAutoMintedRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const mintToken = useCallback(async () => {
    if (disabled) return;
    setIsMintingToken(true);
    setTokenError(null);
    setIsUnavailable(false);
    try {
      if (onMintShortcutToken) {
        const result = await onMintShortcutToken();
        if (result?.token) {
          setShortcutToken(result.token);
        } else {
          setTokenError(t('app.iosShortcutTokenError'));
        }
      } else {
        const result = await mintShortcutToken({
          capabilities,
          fallbackError: t('app.iosShortcutTokenError'),
          unavailableError: t('app.iosShortcutUnavailable'),
        });
        if (result.ok) {
          setShortcutToken(result.token);
        } else {
          setTokenError(result.error);
          setIsUnavailable(result.unavailable);
        }
      }
    } catch {
      setTokenError(t('app.iosShortcutTokenError'));
    } finally {
      setIsMintingToken(false);
    }
  }, [capabilities, disabled, onMintShortcutToken, t]);

  useEffect(() => {
    if (autoMint && !disabled && !hasAutoMintedRef.current) {
      hasAutoMintedRef.current = true;
      void mintToken();
    }
  }, [autoMint, disabled, mintToken]);

  const handleCopyText = useCallback(async (field: CopyField, value: string) => {
    const ok = await copyToClipboard(value);
    if (!ok) return;
    setCopiedField(field);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedField((current) => (current === field ? null : current));
    }, 2000);
  }, []);

  const resolvedEndpointUrl = resolveShortcutEndpointUrl(shortcutEndpointUrl);

  return (
    <div className="space-y-3 text-xs">
      {showHeader && (
        <div>
          <h3 className="font-display font-bold text-xs" style={{ color: 'var(--text-primary)' }}>
            {t('app.iosShortcutGuideTitle')}
          </h3>
          <p className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {t('app.iosShortcutGuideSubtitle')}
          </p>
        </div>
      )}

      <div className="space-y-2">
        {/* Upload Address */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle, var(--border))',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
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
            data-ios-shortcut-copy="url"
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

        {/* Header Name */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle, var(--border))',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutHeaderLabel')}
            </div>
            <code className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-primary)' }}>
              {SHORTCUT_TOKEN_HEADER_NAME}
            </code>
          </div>
          <button
            type="button"
            data-ios-shortcut-copy="header"
            onClick={() => void handleCopyText('header', SHORTCUT_TOKEN_HEADER_NAME)}
            className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
          >
            {copiedField === 'header' ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{t(copiedField === 'header' ? 'common.copied' : 'common.copy')}</span>
          </button>
        </div>

        {/* Shortcut Token */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle, var(--border))',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutTokenLabel')}
            </div>
            <code
              data-ios-shortcut-token-value="true"
              className="block text-[11px] font-mono truncate"
              style={{ color: tokenError ? 'var(--text-danger, #dc2626)' : 'var(--text-primary)' }}
            >
              {isMintingToken
                ? t('app.iosShortcutTokenLoading')
                : tokenError
                  ? tokenError
                  : shortcutToken}
            </code>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {tokenError ? (
              !isUnavailable && (
                <button
                  type="button"
                  data-ios-shortcut-retry="true"
                  onClick={() => void mintToken()}
                  disabled={isMintingToken || disabled}
                  className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0"
                >
                  {t('common.retry')}
                </button>
              )
            ) : (
              <>
                <button
                  type="button"
                  data-ios-shortcut-copy="token"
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
                  data-ios-shortcut-refresh="true"
                  onClick={() => void mintToken()}
                  disabled={isMintingToken || disabled}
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

        {/* File Field Key */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle, var(--border))',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutFieldLabel')}
            </div>
            <code className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-primary)' }}>
              {SHORTCUT_UPLOAD_FIELD_NAME}
            </code>
          </div>
          <button
            type="button"
            data-ios-shortcut-copy="field"
            onClick={() => void handleCopyText('field', SHORTCUT_UPLOAD_FIELD_NAME)}
            className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
          >
            {copiedField === 'field' ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{t(copiedField === 'field' ? 'common.copied' : 'common.copy')}</span>
          </button>
        </div>
      </div>

      <ol className="list-decimal list-inside space-y-1.5 text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
        <li>{t('app.iosShortcutStep1')}</li>
        <li>{t('app.iosShortcutStep2')}</li>
        <li>{t('app.iosShortcutStep3')}</li>
      </ol>

      <details
        data-ios-shortcut-advanced="true"
        className="rounded-lg border px-2.5 py-2"
        style={{
          borderColor: 'var(--border-subtle, var(--border))',
          backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.02))',
        }}
      >
        <summary
          className="cursor-pointer select-none text-[11px] font-semibold list-none flex items-center justify-between gap-2"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>{t('app.iosShortcutAdvancedTitle')}</span>
          <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </summary>
        <p className="text-[11px] leading-snug mt-2" style={{ color: 'var(--text-tertiary)' }}>
          {t('app.iosShortcutAdvancedDesc')}
        </p>
      </details>
    </div>
  );
};

export interface IosShortcutToolsCardProps {
  isConnected: boolean;
  capabilities?: ServerCapabilities | null;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: ShortcutTokenMinter;
}

export const IosShortcutToolsCard: React.FC<IosShortcutToolsCardProps> = ({
  isConnected,
  capabilities,
  shortcutEndpointUrl,
  onMintShortcutToken,
}) => {
  const { t } = useTranslation();
  const [isExpanded, setIsExpanded] = useState(false);
  const panelId = useId();

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="ios-shortcut-tools-card"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Share
            className="w-5 h-5 shrink-0"
            style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('app.iosShortcutGuideTitle')}
            </p>
            <p className="text-xs leading-snug" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutGuideSubtitle')}
            </p>
          </div>
        </div>

        <button
          type="button"
          data-testid="ios-shortcut-tools-toggle"
          aria-expanded={isExpanded}
          aria-controls={panelId}
          onClick={() => setIsExpanded((prev) => !prev)}
          className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs shrink-0 inline-flex items-center gap-1.5"
        >
          <span>{t(isExpanded ? 'tools.iosShortcutHideToggle' : 'tools.iosShortcutSetupToggle')}</span>
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {isExpanded && (
        <div
          id={panelId}
          data-ios-shortcut-guide="true"
          className="pt-3 border-t"
          style={{ borderColor: 'var(--border-subtle, var(--border))' }}
        >
          <IosShortcutGuide
            capabilities={capabilities}
            shortcutEndpointUrl={shortcutEndpointUrl}
            onMintShortcutToken={onMintShortcutToken}
            autoMint={true}
            showHeader={false}
          />
        </div>
      )}
    </div>
  );
};
