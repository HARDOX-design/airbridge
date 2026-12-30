import React from 'react';
import { Check, Copy } from 'lucide-react';

export interface CopyableUrlFieldProps {
  value: string;
  ariaLabel: string;
  copied: boolean;
  copyLabel: string;
  copiedLabel: string;
  onCopy: () => void;
  disabled?: boolean;
}

export const CopyableUrlField: React.FC<CopyableUrlFieldProps> = ({
  value,
  ariaLabel,
  copied,
  copyLabel,
  copiedLabel,
  onCopy,
  disabled = false,
}) => (
  <div
    className="w-full flex items-center gap-2 p-1.5 rounded-xl"
    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
  >
    <input
      type="text"
      readOnly
      value={value}
      aria-label={ariaLabel}
      onFocus={(e) => e.currentTarget.select()}
      className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono rounded-lg ab-focus-inset truncate"
      style={{ color: 'var(--text-primary)' }}
    />
    <button
      type="button"
      onClick={onCopy}
      disabled={disabled}
      className="ab-btn ab-btn-primary h-8 px-3.5 rounded-lg text-xs shrink-0"
    >
      {copied ? (
        <>
          <Check className="w-3.5 h-3.5" />
          <span>{copiedLabel}</span>
        </>
      ) : (
        <>
          <Copy className="w-3.5 h-3.5" />
          <span>{copyLabel}</span>
        </>
      )}
    </button>
  </div>
);
