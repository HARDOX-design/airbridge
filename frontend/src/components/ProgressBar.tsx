import React from 'react';

export interface ProgressBarProps {
  /** Current progress value between min and max. */
  value: number;
  /** Minimum progress value (defaults to 0). */
  min?: number;
  /** Maximum progress value (defaults to 100). */
  max?: number;
  /** Accessible name describing the operation in progress. */
  label: string;
  /** Human-readable progress text exposed via aria-valuetext. */
  valueText?: string;
  /** Optional className for the outer progressbar track. */
  trackClassName?: string;
  /** Optional inline styles for the outer progressbar track. */
  trackStyle?: React.CSSProperties;
  /** Optional className for the inner progress fill bar. */
  fillClassName?: string;
  /** Optional inline styles for the inner progress fill bar. */
  fillStyle?: React.CSSProperties;
  'data-testid'?: string;
}

export const ProgressBar: React.FC<ProgressBarProps> = ({
  value,
  min = 0,
  max = 100,
  label,
  valueText,
  trackClassName = 'w-full h-1.5 rounded-full overflow-hidden',
  trackStyle,
  fillClassName = 'h-full rounded-full transition-all duration-200',
  fillStyle,
  'data-testid': dataTestId,
}) => {
  const safeValue = Number.isFinite(value) ? value : min;
  const clamped = Math.min(max, Math.max(min, safeValue));
  const rounded = Math.round(clamped);
  const span = max - min;
  const percent = span > 0 ? ((clamped - min) / span) * 100 : 0;

  return (
    <div
      role="progressbar"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={rounded}
      aria-valuetext={valueText ?? `${rounded}%`}
      aria-label={label}
      data-testid={dataTestId}
      className={trackClassName}
      style={trackStyle}
    >
      <div
        className={fillClassName}
        style={{
          ...fillStyle,
          width: `${percent}%`,
        }}
      />
    </div>
  );
};
