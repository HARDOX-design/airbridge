import React, { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useTranslation } from '../i18n';
import { mergeAriaDescribedBy } from '../utils/aria';
import { LiveStatusRegion } from './LiveStatusRegion';

export type PassphraseInputSize = 'sm' | 'md' | 'lg';

const SIZE_VARIANT_CLASSES: Record<
  PassphraseInputSize,
  {
    input: string;
    toggleOffset: string;
    icon: string;
  }
> = {
  sm: {
    input: 'h-8 text-xs pr-9',
    toggleOffset: 'right-0.5',
    icon: 'w-3.5 h-3.5',
  },
  md: {
    input: 'h-9 text-xs pr-10',
    toggleOffset: 'right-1',
    icon: 'w-3.5 h-3.5',
  },
  lg: {
    input: 'h-10 text-sm pr-10',
    toggleOffset: 'right-1.5',
    icon: 'w-4 h-4',
  },
};

export interface PassphraseInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  size?: PassphraseInputSize;
  containerClassName?: string;
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
  errorMessage?: string | null;
  errorId?: string;
  errorLang?: string;
  errorTestId?: string;
  renderErrorRegion?: boolean;
}

export const PassphraseInput: React.FC<PassphraseInputProps> = ({
  size = 'md',
  className = '',
  containerClassName = '',
  visible,
  onVisibleChange,
  errorMessage,
  errorId,
  errorLang,
  errorTestId,
  renderErrorRegion,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...inputProps
}) => {
  const { t } = useTranslation();
  const generatedErrorId = useId();
  const [uncontrolledVisible, setUncontrolledVisible] = useState(false);
  const isControlled = visible !== undefined;
  const showPassphrase = isControlled ? visible : uncontrolledVisible;
  const variant = SIZE_VARIANT_CLASSES[size];

  const hasErrorWiring =
    errorMessage !== undefined || errorId !== undefined || Boolean(renderErrorRegion);
  const hasError = Boolean(errorMessage?.trim());
  const resolvedErrorId = errorId ?? generatedErrorId;
  const resolvedAriaInvalid = hasErrorWiring ? hasError : ariaInvalid;
  const resolvedAriaDescribedBy = mergeAriaDescribedBy(
    ariaDescribedBy,
    hasError ? resolvedErrorId : undefined
  );
  const shouldRenderErrorRegion =
    renderErrorRegion ?? (errorMessage !== undefined && errorId === undefined);

  const handleToggleVisibility = () => {
    const nextVisible = !showPassphrase;
    if (!isControlled) {
      setUncontrolledVisible(nextVisible);
    }
    onVisibleChange?.(nextVisible);
  };

  const inputRow = (
    <div className={`relative flex items-center ${containerClassName}`.trim()}>
      <input
        {...inputProps}
        type={showPassphrase ? 'text' : 'password'}
        aria-invalid={resolvedAriaInvalid}
        aria-describedby={resolvedAriaDescribedBy}
        className={`ab-input ${variant.input} w-full ${className}`.trim()}
      />
      <button
        type="button"
        onClick={handleToggleVisibility}
        aria-label={t('shareDownload.showPassphrase')}
        aria-pressed={showPassphrase}
        className={`ab-focus-inset absolute ${variant.toggleOffset} top-1/2 -translate-y-1/2 min-w-7 min-h-7 inline-flex items-center justify-center rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors`}
      >
        {showPassphrase ? (
          <EyeOff className={variant.icon} aria-hidden="true" />
        ) : (
          <Eye className={variant.icon} aria-hidden="true" />
        )}
      </button>
    </div>
  );

  if (!shouldRenderErrorRegion) {
    return inputRow;
  }

  return (
    <div className="space-y-1.5">
      {inputRow}
      <LiveStatusRegion
        id={resolvedErrorId}
        politeness="assertive"
        active={hasError}
        lang={errorLang}
        data-testid={errorTestId}
        className="text-xs font-medium"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {errorMessage}
      </LiveStatusRegion>
    </div>
  );
};
