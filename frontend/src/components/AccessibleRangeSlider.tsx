import React from 'react';

export interface AccessibleRangeSliderProps {
  /** Current numeric value of the slider. */
  value: number;
  /** Minimum value of the slider. */
  min: number;
  /** Maximum value of the slider. */
  max: number;
  /** Step increment for keyboard and pointer adjustments. */
  step?: number;
  /** Called with the new numeric value when the user scrubs or adjusts the slider. */
  onChange: (value: number) => void;
  /** Accessible name describing the slider's purpose (WCAG 2.2 SC 4.1.2). */
  'aria-label': string;
  /** Human-readable formatted value text (e.g. "1:15 of 4:30" or "70%") per WCAG 2.2 SC 4.1.2. */
  'aria-valuetext': string;
  /** Optional secondary buffered progress percentage (0-100), e.g. for media timelines. */
  bufferedPercent?: number;
  /** Disables interaction when true. */
  disabled?: boolean;
  /** Optional className applied to the outer hit-target wrapper. */
  className?: string;
  /** Optional height class for the visual track bar (defaults to 'h-1.5'). */
  trackHeightClassName?: string;
  /** Visual thumb size preset. Defaults to 'md'. */
  thumbSize?: 'sm' | 'md';
  /** Optional test identifier placed on the native range input. */
  'data-testid'?: string;
}

/**
 * Reusable accessible range slider wrapping a native `<input type="range">`.
 * - Enforces at least 24x24 CSS px pointer target height/width (WCAG 2.2 SC 2.5.8 / C42).
 * - Replaces `opacity-0` focus suppression with a visible two-color inset focus ring
 *   via `.ab-focus-inset-within` (`:has(:focus-visible)` with `:focus-within` fallback)
 *   so focus outlines remain visible inside `overflow-hidden` modal frames (WCAG 2.2 SC 2.4.7 / C40 / C45).
 * - Requires `aria-label` and formatted `aria-valuetext` (WCAG 2.2 SC 4.1.2 / G108).
 */
export const AccessibleRangeSlider: React.FC<AccessibleRangeSliderProps> = ({
  value,
  min,
  max,
  step = 1,
  onChange,
  'aria-label': ariaLabel,
  'aria-valuetext': ariaValueText,
  bufferedPercent,
  disabled = false,
  className = '',
  trackHeightClassName = 'h-1.5',
  thumbSize = 'md',
  'data-testid': dataTestId,
}) => {
  const safeMax = max > min ? max : min;
  const clampedValue = Math.max(min, Math.min(safeMax, Number.isFinite(value) ? value : min));
  const fillPct = safeMax > min ? ((clampedValue - min) / (safeMax - min)) * 100 : 0;
  const clampedBuffered =
    bufferedPercent !== undefined && Number.isFinite(bufferedPercent)
      ? Math.max(0, Math.min(100, bufferedPercent))
      : undefined;

  const thumbClasses =
    thumbSize === 'sm'
      ? 'w-2.5 h-2.5'
      : 'w-3 h-3';

  return (
    <div
      className={`relative min-h-6 min-w-6 h-6 flex items-center rounded-md px-1.5 group ab-focus-inset-within ${
        disabled ? 'opacity-50' : ''
      } ${className}`.trim()}
    >
      <div
        className={`relative w-full ${trackHeightClassName} rounded-full overflow-hidden pointer-events-none border`}
        style={{
          background: 'var(--preview-slider-track, rgba(255, 255, 255, 0.4))',
          borderColor: 'var(--preview-slider-track-border, rgba(255, 255, 255, 0.45))',
        }}
        aria-hidden="true"
      >
        {clampedBuffered !== undefined && (
          <div
            className="absolute left-0 top-0 h-full rounded-full transition-[width] duration-150"
            style={{
              width: `${clampedBuffered}%`,
              background: 'var(--preview-slider-buffer, rgba(255, 255, 255, 0.25))',
            }}
          />
        )}
        <div
          className="absolute left-0 top-0 h-full rounded-full"
          style={{ width: `${fillPct}%`, background: 'var(--preview-slider-fill, #60A5FA)' }}
        />
      </div>
      <div className="pointer-events-none absolute inset-x-1.5 top-1/2 -translate-y-1/2" aria-hidden="true">
        <span
          className={`block absolute top-1/2 -translate-y-1/2 -translate-x-1/2 ${thumbClasses} rounded-full shadow-md transition-transform group-hover:scale-125`}
          style={{ left: `${fillPct}%`, background: 'var(--preview-slider-fill, #60A5FA)' }}
        />
      </div>
      <input
        type="range"
        min={min}
        max={safeMax}
        step={step}
        value={clampedValue}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={ariaLabel}
        aria-valuetext={ariaValueText}
        data-testid={dataTestId}
        className="ab-range-input absolute inset-0 w-full h-full min-h-6 min-w-6 m-0 cursor-pointer disabled:cursor-not-allowed"
      />
    </div>
  );
};
