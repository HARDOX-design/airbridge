import React, { useId } from 'react';
import { LiveStatusRegion } from './LiveStatusRegion';
import { PassphraseInput } from './PassphraseInput';
import { ProgressBar } from './ProgressBar';
import type { DecryptStage } from '../hooks/useEncryptedFileDecrypt';
import type { DownloadProgress } from '../utils/e2ee';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export type EncryptedDecryptSurfaceToken = 'var(--surface-alt)' | 'var(--surface)';
export type EncryptedDecryptLayout = 'stacked' | 'compact';

export interface EncryptedDecryptPanelProps {
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  manualHttpsGuidance?: string;
  passphrase: string;
  onPassphraseChange: (value: string) => void;
  isDecrypting: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  errorMessage: string | null;
  errorLang?: string;
  onSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  testIdPrefix: string;
  layout?: EncryptedDecryptLayout;
  formTestId?: string;
  progressBarTestId?: string;
  errorTestId?: string;
  inputTestId?: string;
  inputPlaceholder?: string;
  decryptingStageLabel?: string;
  downloadingStageLabel?: string;
  inputSize?: 'md' | 'lg';
  inputId?: string;
  inputLabel?: string;
  inputAriaLabel?: string;
  inputDisabled?: boolean;
  surfaceBackground?: EncryptedDecryptSurfaceToken;
  fallbackContainerClassName?: string;
  fallbackCardClassName?: string;
  formClassName?: string;
  fallbackActions?: React.ReactNode;
  formActions: React.ReactNode;
  formFooter?: React.ReactNode;
  onDismiss?: () => void;
  dismissDisabled?: boolean;
  dismissTestId?: string;
}

export const EncryptedDecryptPanel: React.FC<EncryptedDecryptPanelProps> = ({
  webCryptoReady,
  httpsSwitchUrl,
  manualHttpsGuidance,
  passphrase,
  onPassphraseChange,
  isDecrypting,
  decryptStage,
  decryptProgress,
  errorMessage,
  errorLang,
  onSubmit,
  testIdPrefix,
  layout = 'stacked',
  formTestId,
  progressBarTestId,
  errorTestId,
  inputTestId,
  inputPlaceholder,
  decryptingStageLabel,
  downloadingStageLabel,
  inputSize = 'md',
  inputId,
  inputLabel,
  inputAriaLabel,
  inputDisabled,
  surfaceBackground = 'var(--surface-alt)',
  fallbackContainerClassName = 'space-y-4',
  fallbackCardClassName = 'rounded-xl p-3.5 text-xs space-y-1.5',
  formClassName = 'space-y-3',
  fallbackActions,
  formActions,
  formFooter,
  onDismiss,
  dismissDisabled = false,
  dismissTestId,
}) => {
  const { t } = useTranslation();
  const errorId = useId();
  const isCompact = layout === 'compact';

  if (!webCryptoReady) {
    return (
      <div className={fallbackContainerClassName}>
        <div
          className={fallbackCardClassName}
          style={{
            background: surfaceBackground,
            border: '1px solid var(--border)',
          }}
        >
          <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('shareDownload.webCryptoRequired')}
          </p>
          <p style={{ color: 'var(--text-secondary)' }}>
            {httpsSwitchUrl
              ? t('shareDownload.switchToHttps')
              : (manualHttpsGuidance ?? t('shareDownload.webCryptoRequired'))}
          </p>
        </div>
        {fallbackActions}
      </div>
    );
  }

  const passphraseInput = (
    <PassphraseInput
      id={inputId}
      size={inputSize}
      containerClassName={isCompact ? 'flex-1 min-w-[160px]' : undefined}
      value={passphrase}
      onChange={(e) => onPassphraseChange(e.target.value)}
      placeholder={inputPlaceholder ?? t('shareDownload.passphrasePlaceholder')}
      aria-label={inputAriaLabel}
      autoFocus
      disabled={inputDisabled ?? isDecrypting}
      errorMessage={errorMessage}
      errorId={errorId}
      renderErrorRegion={false}
      data-testid={inputTestId}
    />
  );

  const resolvedDecryptingStageLabel = decryptingStageLabel ?? t('vaultDecrypt.decryptingFile');
  const resolvedDownloadingStageLabel = downloadingStageLabel ?? t('vaultDecrypt.downloading');

  return (
    <form onSubmit={onSubmit} className={formClassName} data-testid={formTestId}>
      {isCompact ? (
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
          {passphraseInput}
          <div className="flex items-center gap-2 shrink-0">
            {!isDecrypting && onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                disabled={dismissDisabled}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs whitespace-nowrap shrink-0"
                data-testid={dismissTestId ?? `${testIdPrefix}-dismiss`}
              >
                {t('common.cancel')}
              </button>
            )}
            {formActions}
          </div>
        </div>
      ) : inputLabel ? (
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={inputId}
            className="text-xs font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {inputLabel}
          </label>
          {passphraseInput}
        </div>
      ) : (
        passphraseInput
      )}

      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={isDecrypting}
        data-testid={`${testIdPrefix}-stage-status`}
      >
        {isDecrypting
          ? decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
            ? t('vaultDecrypt.decryptingFile')
            : t('shareDownload.downloadingEncrypted')
          : null}
      </LiveStatusRegion>

      {isDecrypting && (
        <div className={isCompact ? 'space-y-1' : 'space-y-1.5'}>
          <div
            className="flex items-center justify-between text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>
              {decryptStage === 'streaming_decrypt'
                ? decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.decryptingAndSavingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.decryptingAndSaving')
                : decryptStage === 'decrypting'
                  ? resolvedDecryptingStageLabel
                  : decryptProgress && decryptProgress.percent !== null
                    ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                    : resolvedDownloadingStageLabel}
            </span>
            {(decryptStage === 'downloading' || decryptStage === 'streaming_decrypt') &&
              decryptProgress && (
                <span>
                  {decryptProgress.total > 0
                    ? `${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`
                    : formatByteCount(decryptProgress.loaded)}
                </span>
              )}
          </div>
          <ProgressBar
            value={decryptStage === 'decrypting' ? 100 : (decryptProgress?.percent ?? 15)}
            label={
              decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
                ? t('vaultDecrypt.decryptingProgressAria')
                : t('vaultDecrypt.downloadingProgressAria')
            }
            valueText={
              decryptStage === 'streaming_decrypt'
                ? decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.decryptingAndSavingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.decryptingAndSavingValueText')
                : decryptStage === 'decrypting'
                  ? t('vaultDecrypt.decryptingValueText')
                  : decryptProgress && decryptProgress.percent !== null
                    ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                    : t('vaultDecrypt.downloadingValueText')
            }
            trackStyle={{ background: surfaceBackground }}
            fillStyle={{ background: 'var(--success)' }}
            data-testid={progressBarTestId ?? `${testIdPrefix}-progressbar`}
          />
        </div>
      )}

      <LiveStatusRegion
        id={errorId}
        politeness="assertive"
        active={Boolean(errorMessage)}
        lang={errorLang}
        data-testid={errorTestId ?? `${testIdPrefix}-error`}
        className="text-xs font-medium"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {errorMessage}
      </LiveStatusRegion>

      {!isCompact && formActions}
      {formFooter}
    </form>
  );
};
