import React, { useCallback, useId, useRef } from 'react';
import { mergeAriaDescribedBy } from '../utils/aria';
import { LiveStatusRegion } from './LiveStatusRegion';

interface PinCodeErrorProps {
  /** Whether the PIN/code input is currently in an invalid/error state. */
  isError?: boolean;
  /** Optional error message text (used when rendering a built-in LiveStatusRegion or inferring error state). */
  errorMessage?: string | null;
  /** External status/error region ID to reference via aria-describedby when isError is true. */
  errorId?: string;
  /** Optional BCP-47 language tag for the built-in error LiveStatusRegion. */
  errorLang?: string;
  /** Optional data-testid for the built-in error LiveStatusRegion. */
  errorTestId?: string;
  /** Explicitly control whether PinCodeInput renders a built-in assertive LiveStatusRegion. */
  renderErrorRegion?: boolean;
}

export interface SinglePinCodeInputProps
  extends PinCodeErrorProps,
    Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> {
  mode: 'single';
  value: string;
  onValueChange: (nextValue: string) => void;
  maxLength?: number;
}

export interface SegmentedPinCodeInputProps extends PinCodeErrorProps {
  mode: 'segmented';
  digits: string[];
  onDigitsChange: (nextDigits: string[]) => void;
  length?: number;
  separatorAfter?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  groupAriaLabel: string;
  getDigitAriaLabel: (index: number) => string;
  groupClassName?: string;
  inputClassName?: string;
  'aria-describedby'?: string;
  firstInputRef?: React.Ref<HTMLInputElement>;
}

export type PinCodeInputProps = SinglePinCodeInputProps | SegmentedPinCodeInputProps;

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

const SinglePinCodeInput: React.FC<SinglePinCodeInputProps> = ({
  mode: _mode,
  value,
  onValueChange,
  maxLength = 4,
  isError,
  errorMessage,
  errorId,
  errorLang,
  errorTestId,
  renderErrorRegion,
  className = 'ab-input text-center font-mono text-base tracking-[0.35em] font-semibold',
  inputMode = 'numeric',
  pattern = '[0-9]*',
  autoComplete = 'one-time-code',
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...inputProps
}) => {
  const generatedErrorId = useId();
  const hasErrorWiring =
    isError !== undefined ||
    errorMessage !== undefined ||
    errorId !== undefined ||
    Boolean(renderErrorRegion);
  const hasError = Boolean(isError ?? errorMessage?.trim());
  const resolvedErrorId = errorId ?? generatedErrorId;
  const resolvedAriaInvalid = hasErrorWiring ? hasError : ariaInvalid;
  const resolvedAriaDescribedBy = mergeAriaDescribedBy(
    ariaDescribedBy,
    hasError ? resolvedErrorId : undefined
  );
  const shouldRenderErrorRegion =
    renderErrorRegion ?? (errorMessage !== undefined && errorId === undefined);

  const inputElement = (
    <input
      {...inputProps}
      type="text"
      inputMode={inputMode}
      pattern={pattern}
      maxLength={maxLength}
      autoComplete={autoComplete}
      value={value}
      onChange={(e) => {
        onValueChange(e.target.value.replace(/[^0-9]/g, '').slice(0, maxLength));
      }}
      aria-invalid={resolvedAriaInvalid}
      aria-describedby={resolvedAriaDescribedBy}
      className={className}
    />
  );

  if (!shouldRenderErrorRegion) {
    return inputElement;
  }

  return (
    <div className="space-y-1.5">
      {inputElement}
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

const SegmentedPinCodeInput: React.FC<SegmentedPinCodeInputProps> = ({
  digits,
  onDigitsChange,
  length = 6,
  separatorAfter = 3,
  disabled = false,
  autoFocus = false,
  groupAriaLabel,
  getDigitAriaLabel,
  groupClassName = 'grid grid-cols-[repeat(3,minmax(0,1fr))_auto_repeat(3,minmax(0,1fr))] items-center gap-1.5 sm:gap-2 mb-5',
  inputClassName = 'digit-input w-full min-w-0 h-12 sm:h-[54px] rounded-xl font-mono text-xl sm:text-2xl font-bold text-center tabular-nums',
  isError,
  errorMessage,
  errorId,
  errorLang,
  errorTestId,
  renderErrorRegion,
  'aria-describedby': ariaDescribedBy,
  firstInputRef,
}) => {
  const generatedErrorId = useId();
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);

  const hasErrorWiring =
    isError !== undefined ||
    errorMessage !== undefined ||
    errorId !== undefined ||
    Boolean(renderErrorRegion);
  const hasError = Boolean(isError ?? errorMessage?.trim());
  const resolvedErrorId = errorId ?? generatedErrorId;
  const resolvedAriaInvalid = hasErrorWiring ? hasError : undefined;
  const resolvedAriaDescribedBy = mergeAriaDescribedBy(
    ariaDescribedBy,
    hasError ? resolvedErrorId : undefined
  );
  const shouldRenderErrorRegion =
    renderErrorRegion ?? (errorMessage !== undefined && errorId === undefined);

  const fillFromString = useCallback(
    (raw: string, startIndex: number) => {
      const cleaned = String(raw || '').replace(/[^0-9]/g, '');
      if (!cleaned) return;

      const next = Array.from({ length }, (_, idx) => digits[idx] ?? '');
      let cursor = startIndex;
      for (let i = 0; i < cleaned.length && cursor < length; i += 1) {
        next[cursor] = cleaned.charAt(i);
        cursor += 1;
      }
      onDigitsChange(next);

      const nextFocus = Math.min(startIndex + cleaned.length, length - 1);
      inputRefs.current[nextFocus]?.focus();
    },
    [digits, length, onDigitsChange]
  );

  const handleDigitChange = useCallback(
    (index: number, rawValue: string) => {
      const cleaned = rawValue.replace(/[^0-9]/g, '');
      if (cleaned.length > 1) {
        fillFromString(cleaned, index);
        return;
      }

      const next = Array.from({ length }, (_, idx) => digits[idx] ?? '');
      next[index] = cleaned;
      onDigitsChange(next);

      if (cleaned && index < length - 1) {
        inputRefs.current[index + 1]?.focus();
      }
    },
    [digits, fillFromString, length, onDigitsChange]
  );

  const handleDigitKeyDown = useCallback(
    (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Backspace' && !digits[index] && index > 0) {
        e.preventDefault();
        const next = Array.from({ length }, (_, idx) => digits[idx] ?? '');
        next[index - 1] = '';
        onDigitsChange(next);
        inputRefs.current[index - 1]?.focus();
      } else if (e.key === 'ArrowLeft' && index > 0) {
        e.preventDefault();
        inputRefs.current[index - 1]?.focus();
      } else if (e.key === 'ArrowRight' && index < length - 1) {
        e.preventDefault();
        inputRefs.current[index + 1]?.focus();
      }
    },
    [digits, length, onDigitsChange]
  );

  const handleDigitPaste = useCallback(
    (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
      const text = e.clipboardData?.getData('text');
      if (text) {
        e.preventDefault();
        fillFromString(text, index);
      }
    },
    [fillFromString]
  );

  const renderDigitInput = (index: number) => (
    <input
      key={index}
      ref={(el) => {
        inputRefs.current[index] = el;
        if (index === 0) {
          assignRef(firstInputRef, el);
        }
      }}
      className={inputClassName}
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={1}
      autoComplete={index === 0 ? 'one-time-code' : 'off'}
      aria-label={getDigitAriaLabel(index)}
      aria-invalid={resolvedAriaInvalid}
      aria-describedby={resolvedAriaDescribedBy}
      data-index={index}
      value={digits[index] ?? ''}
      disabled={disabled}
      autoFocus={autoFocus && index === 0}
      onChange={(e) => handleDigitChange(index, e.target.value)}
      onKeyDown={(e) => handleDigitKeyDown(index, e)}
      onPaste={(e) => handleDigitPaste(index, e)}
    />
  );

  const indices = Array.from({ length }, (_, idx) => idx);
  const hasSeparator = separatorAfter > 0 && separatorAfter < length;

  const groupElement = (
    <div
      className={groupClassName}
      role="group"
      dir="ltr"
      aria-label={groupAriaLabel}
    >
      {hasSeparator ? (
        <>
          {indices.slice(0, separatorAfter).map(renderDigitInput)}
          <span
            className="font-bold text-lg select-none px-0.5"
            style={{ color: 'var(--text-secondary)' }}
            aria-hidden="true"
          >
            -
          </span>
          {indices.slice(separatorAfter).map(renderDigitInput)}
        </>
      ) : (
        indices.map(renderDigitInput)
      )}
    </div>
  );

  if (!shouldRenderErrorRegion) {
    return groupElement;
  }

  return (
    <div className="space-y-1.5">
      {groupElement}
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

export const PinCodeInput: React.FC<PinCodeInputProps> = (props) => {
  if (props.mode === 'segmented') {
    return <SegmentedPinCodeInput {...props} />;
  }
  return <SinglePinCodeInput {...props} />;
};
