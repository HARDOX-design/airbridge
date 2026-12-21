import React from 'react';
import { Lock, Unlock } from 'lucide-react';
import { useTranslation } from '../i18n';
import { PassphraseInput } from './PassphraseInput';

export interface UploadEncryptionToggleProps {
  encryptEnabled: boolean;
  encryptionActive: boolean;
  onToggle: () => void;
  size?: 'sm' | 'md';
}

export const UploadEncryptionToggle: React.FC<UploadEncryptionToggleProps> = ({
  encryptEnabled,
  encryptionActive,
  onToggle,
  size = 'md',
}) => {
  const { t } = useTranslation();
  const isSmall = size === 'sm';
  const iconClass = isSmall ? 'w-3 h-3' : 'w-3.5 h-3.5';

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={encryptEnabled}
      className={`apple-press inline-flex items-center gap-1.5 px-3 rounded-full border transition-colors ${
        isSmall ? 'py-1 text-[11px] font-semibold' : 'py-1.5 text-xs font-medium'
      }`}
      style={{
        background: encryptionActive ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
        borderColor: encryptionActive ? 'rgba(16, 185, 129, 0.35)' : 'var(--border)',
        color: encryptionActive ? 'var(--success)' : 'var(--text-secondary)',
      }}
      title={t('stagingQueue.e2eeTitle')}
      data-testid="upload-encrypt-toggle"
    >
      {encryptionActive ? (
        <Lock className={iconClass} aria-hidden="true" />
      ) : (
        <Unlock className={iconClass} aria-hidden="true" />
      )}
      <span>
        {encryptionActive ? t('stagingQueue.e2eeOn') : t('fileTransfer.encryptUpload')}
      </span>
    </button>
  );
};

export interface UploadEncryptionPanelProps {
  encryptEnabled: boolean;
  webCryptoReady: boolean;
  encryptPassphrase: string;
  onChangeEncryptPassphrase?: (value: string) => void;
  httpsSwitchUrl?: string | null;
  variant: 'radar' | 'staging';
}

export const UploadEncryptionPanel: React.FC<UploadEncryptionPanelProps> = ({
  encryptEnabled,
  webCryptoReady,
  encryptPassphrase,
  onChangeEncryptPassphrase,
  httpsSwitchUrl = null,
  variant,
}) => {
  const { t } = useTranslation();

  if (!encryptEnabled) {
    return null;
  }

  const isStaging = variant === 'staging';

  if (webCryptoReady) {
    return (
      <div
        className={
          isStaging
            ? 'mb-4 p-3 rounded-xl space-y-1.5'
            : 'w-full max-w-xs sm:max-w-sm space-y-1.5'
        }
        style={
          isStaging
            ? { background: 'var(--surface-alt)', border: '1px solid var(--border)' }
            : undefined
        }
        data-testid="upload-encrypt-passphrase-panel"
      >
        <PassphraseInput
          size="sm"
          value={encryptPassphrase}
          onChange={(e) => onChangeEncryptPassphrase?.(e.target.value)}
          placeholder={t('stagingQueue.passphrasePlaceholder')}
          aria-label={t('stagingQueue.passphrasePlaceholder')}
        />
        <p
          className={`text-[11px]${isStaging ? '' : ' text-center'}`}
          style={{ color: 'var(--text-tertiary)' }}
        >
          {t('stagingQueue.e2eeReadyHint')}
        </p>
      </div>
    );
  }

  const handoffMessage = httpsSwitchUrl
    ? isStaging
      ? t('stagingQueue.e2eeSwitchHttpsHint')
      : t('fileTransfer.encryptHttpsHint')
    : t('stagingQueue.e2eeUnavailableHint');

  return (
    <div
      role="status"
      className={`${
        isStaging ? 'mb-4 ' : ''
      }w-full rounded-xl px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-start`}
      style={{
        background: 'var(--surface-alt)',
        border: '1px solid var(--border)',
      }}
      data-testid="upload-encrypt-https-handoff"
    >
      <div className="flex items-start sm:items-center gap-2.5 min-w-0">
        <div
          className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <Lock className="w-4 h-4" aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('fileTransfer.encryptUpload')}
          </p>
          <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {handoffMessage}
          </p>
        </div>
      </div>
      {httpsSwitchUrl && (
        <a
          href={httpsSwitchUrl}
          className="ab-btn ab-btn-success h-8 px-3 text-xs shrink-0 justify-center"
          data-testid="upload-encrypt-https-link"
        >
          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{t('shareDownload.switchToHttps')}</span>
        </a>
      )}
    </div>
  );
};
