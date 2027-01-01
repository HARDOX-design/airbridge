import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, RefreshCw, Share } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import { useFocusTransition } from '../hooks/useFocusTransition.ts';
import { getAsyncActionControlState } from '../utils/aria.ts';
import type { ServerCapabilities } from '../utils/serverCapabilities.ts';
import {
  SHORTCUT_TOKEN_HEADER_NAME,
  SHORTCUT_UPLOAD_FIELD_NAME,
  mintShortcutToken,
  resolveShortcutEndpointUrl,
} from '../utils/iosShortcut.ts';
import { AccessibleCopyButton } from './AccessibleCopyButton.tsx';
import { LiveStatusRegion } from './LiveStatusRegion.tsx';

export type ShortcutTokenMinter = () => Promise<{ token: string; expiresInMs?: number }>;

export interface IosShortcutGuideProps {
  capabilities?: ServerCapabilities | null;
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: ShortcutTokenMinter;
  autoMint?: boolean;
  showHeader?: boolean;
  disabled?: boolean;
  onStatusAnnouncement?: (message: string) => void;
  onErrorAnnouncement?: (message: string) => void;
}

export const IosShortcutGuide: React.FC<IosShortcutGuideProps> = ({
  capabilities,
  shortcutEndpointUrl,
  onMintShortcutToken,
  autoMint = true,
  showHeader = true,
  disabled = false,
  onStatusAnnouncement,
  onErrorAnnouncement,
}) => {
  const { t } = useTranslation();
  const { scheduleFocus } = useFocusTransition();
  const [shortcutToken, setShortcutToken] = useState<string>('');
  const [isMintingToken, setIsMintingToken] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [isUnavailable, setIsUnavailable] = useState(false);
  const [localStatusAnnouncement, setLocalStatusAnnouncement] = useState('');
  const [localErrorAnnouncement, setLocalErrorAnnouncement] = useState('');

  const hasAutoMintedRef = useRef(false);
  const mountedRef = useRef(true);
  const isMintingRef = useRef(false);
  const pendingFocusAfterRetryRef = useRef(false);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const tokenCopyButtonRef = useRef<HTMLButtonElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);

  const reportStatus = useCallback(
    (message: string) => {
      if (onStatusAnnouncement) {
        onStatusAnnouncement(message);
      } else {
        setLocalStatusAnnouncement(message);
      }
    },
    [onStatusAnnouncement]
  );

  const reportError = useCallback(
    (message: string) => {
      if (onErrorAnnouncement) {
        onErrorAnnouncement(message);
      } else {
        setLocalErrorAnnouncement(message);
      }
    },
    [onErrorAnnouncement]
  );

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

  const tokenActionState = getAsyncActionControlState(disabled, isMintingToken);

  const mintToken = useCallback(async () => {
    if (disabled || isMintingRef.current) return;
    isMintingRef.current = true;
    setIsMintingToken(true);
    reportError('');
    reportStatus(t('app.iosShortcutTokenLoading'));
    try {
      if (onMintShortcutToken) {
        const result = await onMintShortcutToken();
        if (!mountedRef.current) return;
        if (result?.token) {
          pendingFocusAfterRetryRef.current =
            typeof document !== 'undefined' &&
            retryButtonRef.current !== null &&
            document.activeElement === retryButtonRef.current;
          setShortcutToken(result.token);
          setTokenError(null);
          setIsUnavailable(false);
          reportError('');
          reportStatus(t('app.iosShortcutTokenReady'));
        } else {
          pendingFocusAfterRetryRef.current = false;
          const errMsg = t('app.iosShortcutTokenError');
          setTokenError(errMsg);
          setIsUnavailable(false);
          reportStatus('');
          reportError(errMsg);
        }
      } else {
        const result = await mintShortcutToken({
          capabilities,
          fallbackError: t('app.iosShortcutTokenError'),
          unavailableError: t('app.iosShortcutUnavailable'),
        });
        if (!mountedRef.current) return;
        if (result.ok) {
          pendingFocusAfterRetryRef.current =
            typeof document !== 'undefined' &&
            retryButtonRef.current !== null &&
            document.activeElement === retryButtonRef.current;
          setShortcutToken(result.token);
          setTokenError(null);
          setIsUnavailable(false);
          reportError('');
          reportStatus(t('app.iosShortcutTokenReady'));
        } else {
          pendingFocusAfterRetryRef.current = false;
          setTokenError(result.error);
          setIsUnavailable(result.unavailable);
          reportStatus('');
          reportError(result.error);
        }
      }
    } catch {
      if (!mountedRef.current) return;
      pendingFocusAfterRetryRef.current = false;
      const errMsg = t('app.iosShortcutTokenError');
      setTokenError(errMsg);
      setIsUnavailable(false);
      reportStatus('');
      reportError(errMsg);
    } finally {
      isMintingRef.current = false;
      if (mountedRef.current) {
        setIsMintingToken(false);
      }
    }
  }, [capabilities, disabled, onMintShortcutToken, reportError, reportStatus, t]);

  useEffect(() => {
    if (autoMint && !disabled && !hasAutoMintedRef.current) {
      hasAutoMintedRef.current = true;
      void mintToken();
    }
  }, [autoMint, disabled, mintToken]);

  const handleMintTokenAction = useCallback(() => {
    if (!tokenActionState.isInteractive) return;
    void mintToken();
  }, [mintToken, tokenActionState.isInteractive]);

  const resolvedEndpointUrl = resolveShortcutEndpointUrl(shortcutEndpointUrl);
  const useExternalLiveRegions = Boolean(onStatusAnnouncement || onErrorAnnouncement);
  const copyButtonClassName =
    'ab-btn ab-btn-ghost text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1';
  const copiedIcon = (
    <Check
      className="w-3.5 h-3.5"
      style={{ color: 'var(--status-success-text)' }}
      aria-hidden="true"
    />
  );

  return (
    <div className="space-y-3 text-xs">
      {!useExternalLiveRegions && (
        <>
          <LiveStatusRegion
            politeness="polite"
            visuallyHidden
            active={Boolean(localStatusAnnouncement)}
          >
            {localStatusAnnouncement}
          </LiveStatusRegion>
          <LiveStatusRegion
            politeness="assertive"
            visuallyHidden
            active={Boolean(localErrorAnnouncement)}
          >
            {localErrorAnnouncement}
          </LiveStatusRegion>
        </>
      )}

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
            borderColor: 'var(--border)',
            backgroundColor: 'var(--surface-alt)',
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
          <AccessibleCopyButton
            data-testid="ios-shortcut-copy-url"
            statusTestId="ios-shortcut-copy-url-status"
            text={resolvedEndpointUrl}
            idleLabel={t('app.iosShortcutCopyUrl')}
            copiedStatusMessage={t('app.iosShortcutUrlCopied')}
            idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
            copiedIcon={copiedIcon}
            className={copyButtonClassName}
          />
        </div>

        {/* Header Name */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--surface-alt)',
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
          <AccessibleCopyButton
            text={SHORTCUT_TOKEN_HEADER_NAME}
            idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
            copiedIcon={copiedIcon}
            className={copyButtonClassName}
          />
        </div>

        {/* Shortcut Token */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--surface-alt)',
          }}
        >
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutTokenLabel')}
            </div>
            <code
              data-ios-shortcut-token-value="true"
              className={`block text-[11px] font-mono ${tokenError && !isMintingToken ? 'break-words leading-snug' : 'truncate'}`}
              style={{
                color: tokenError && !isMintingToken ? 'var(--status-danger-text)' : 'var(--text-primary)',
              }}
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
                  ref={retryButtonRef}
                  type="button"
                  data-ios-shortcut-retry="true"
                  data-testid="ios-shortcut-retry-token"
                  onClick={handleMintTokenAction}
                  disabled={tokenActionState.disabled}
                  aria-disabled={tokenActionState['aria-disabled']}
                  aria-busy={tokenActionState['aria-busy']}
                  className={`ab-btn ab-btn-ghost text-[11px] h-8 px-2.5 shrink-0 ${tokenActionState.isBusyOnly ? 'opacity-60 cursor-wait' : ''}`}
                >
                  {t('common.retry')}
                </button>
              )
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
                  copiedIcon={copiedIcon}
                  className={copyButtonClassName}
                />
                <button
                  ref={refreshButtonRef}
                  type="button"
                  data-ios-shortcut-refresh="true"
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

        {/* File Field Key */}
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--surface-alt)',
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
          <AccessibleCopyButton
            text={SHORTCUT_UPLOAD_FIELD_NAME}
            idleIcon={<Copy className="w-3.5 h-3.5" aria-hidden="true" />}
            copiedIcon={copiedIcon}
            className={copyButtonClassName}
          />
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
          borderColor: 'var(--border)',
          backgroundColor: 'var(--surface-alt)',
        }}
      >
        <summary
          className="cursor-pointer select-none text-[11px] font-semibold list-none flex items-center justify-between gap-2"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>{t('app.iosShortcutAdvancedTitle')}</span>
          <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </summary>
        <p className="text-[11px] leading-snug mt-2" style={{ color: 'var(--text-secondary)' }}>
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
          style={{ borderColor: 'var(--border)' }}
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
