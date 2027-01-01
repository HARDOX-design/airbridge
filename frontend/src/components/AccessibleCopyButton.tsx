import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import { mergeAriaDescribedBy } from '../utils/aria';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';

export interface AccessibleCopyButtonProps {
  /** Text to copy in uncontrolled mode when `onCopy` is not provided. */
  text?: string;
  /** Controlled copy handler. When provided, supersedes internal `copyToClipboard(text)`. */
  onCopy?: () => void | Promise<void>;
  /** Controlled copied state. When omitted, internal state tracks copy success for `resetDelayMs`. */
  copied?: boolean;
  /** Callback fired after an uncontrolled copy succeeds. */
  onCopied?: () => void;
  /** Callback fired after an uncontrolled copy fails. */
  onCopyFailed?: () => void;
  /** Duration in ms before uncontrolled copied state and status announcement reset (default: 2000). */
  resetDelayMs?: number;
  /** Visible text in idle state (defaults to `t('common.copy')`). Also forms the accessible name. */
  idleLabel?: string;
  /** Visible text in copied state (defaults to `t('common.copied')`). Also forms the accessible name. */
  copiedLabel?: string;
  /** Optional supplemental context exposed via `aria-describedby` (never overrides visible label). */
  description?: string;
  /** Localized polite status message announced on copy success (defaults to `copiedLabel` / `t('common.copied')`). */
  copiedStatusMessage?: string;
  /** Localized polite status message announced on copy failure in uncontrolled mode. */
  failedStatusMessage?: string;
  /**
   * Whether to render an embedded visually hidden `LiveStatusRegion` (`role="status"`).
   * Defaults to `true`. Set to `false` when a parent already announces copy feedback via toast.
   */
  announceStatus?: boolean;
  idleIcon?: React.ReactNode;
  copiedIcon?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  copiedStyle?: React.CSSProperties;
  idleLabelClassName?: string;
  copiedLabelClassName?: string;
  idleLabelStyle?: React.CSSProperties;
  copiedLabelStyle?: React.CSSProperties;
  title?: string;
  disabled?: boolean;
  'aria-describedby'?: string;
  'data-testid'?: string;
  statusTestId?: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
}

export const AccessibleCopyButton: React.FC<AccessibleCopyButtonProps> = ({
  text,
  onCopy,
  copied: controlledCopied,
  onCopied,
  onCopyFailed,
  resetDelayMs = 2000,
  idleLabel,
  copiedLabel,
  description,
  copiedStatusMessage,
  failedStatusMessage,
  announceStatus = true,
  idleIcon,
  copiedIcon,
  className,
  style,
  copiedStyle,
  idleLabelClassName,
  copiedLabelClassName,
  idleLabelStyle,
  copiedLabelStyle,
  title,
  disabled = false,
  'aria-describedby': ariaDescribedByProp,
  'data-testid': dataTestId,
  statusTestId,
  buttonRef,
}) => {
  const { t } = useTranslation();
  const descriptionId = useId();
  const [internalCopied, setInternalCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevControlledCopiedRef = useRef<boolean>(Boolean(controlledCopied));

  const resolvedIdleLabel = idleLabel ?? t('common.copy');
  const resolvedCopiedLabel = copiedLabel ?? t('common.copied');
  const resolvedCopiedStatus = copiedStatusMessage ?? resolvedCopiedLabel;
  const isControlled = controlledCopied !== undefined;
  const isCopied = isControlled ? controlledCopied : internalCopied;

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isControlled) return;
    const wasCopied = prevControlledCopiedRef.current;
    prevControlledCopiedRef.current = Boolean(controlledCopied);
    if (!announceStatus) return;
    if (controlledCopied && !wasCopied) {
      setStatusMessage(resolvedCopiedStatus);
    } else if (!controlledCopied && wasCopied) {
      setStatusMessage('');
    }
  }, [announceStatus, controlledCopied, isControlled, resolvedCopiedStatus]);

  const scheduleReset = () => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      setInternalCopied(false);
      setStatusMessage('');
      resetTimerRef.current = null;
    }, resetDelayMs);
  };

  const handleClick = async () => {
    if (disabled) return;
    if (onCopy) {
      await onCopy();
      return;
    }
    if (!text) return;
    const ok = await copyToClipboard(text);
    if (ok) {
      setInternalCopied(true);
      if (announceStatus) {
        setStatusMessage(resolvedCopiedStatus);
      }
      onCopied?.();
      scheduleReset();
    } else {
      if (announceStatus && failedStatusMessage) {
        setStatusMessage(failedStatusMessage);
        scheduleReset();
      }
      onCopyFailed?.();
    }
  };

  const trimmedDescription = description?.trim() || '';
  const mergedDescribedBy = mergeAriaDescribedBy(
    ariaDescribedByProp,
    trimmedDescription ? descriptionId : undefined
  );
  const resolvedStyle = isCopied && copiedStyle ? copiedStyle : style;

  const renderedIdleIcon = idleIcon ?? <Copy className="w-3 h-3" aria-hidden="true" />;
  const renderedCopiedIcon = copiedIcon ?? (
    <Check
      className="w-3 h-3"
      style={{ color: 'var(--status-success-text)' }}
      aria-hidden="true"
    />
  );

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid={dataTestId}
        onClick={() => void handleClick()}
        disabled={disabled}
        title={title}
        aria-describedby={mergedDescribedBy}
        className={className}
        style={resolvedStyle}
      >
        {isCopied ? (
          <>
            {renderedCopiedIcon}
            <span className={copiedLabelClassName} style={copiedLabelStyle}>
              {resolvedCopiedLabel}
            </span>
          </>
        ) : (
          <>
            {renderedIdleIcon}
            <span className={idleLabelClassName} style={idleLabelStyle}>
              {resolvedIdleLabel}
            </span>
          </>
        )}
      </button>
      {trimmedDescription && (
        <span id={descriptionId} className="sr-only">
          {trimmedDescription}
        </span>
      )}
      {announceStatus && (
        <LiveStatusRegion
          politeness="polite"
          visuallyHidden
          active={Boolean(statusMessage)}
          data-testid={statusTestId}
        >
          {statusMessage}
        </LiveStatusRegion>
      )}
    </>
  );
};
