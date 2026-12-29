import React from 'react';

/**
 * Shared inset focus-visible ring aligned with CSS tokens in `frontend/src/index.css`
 * (`--focus-ring` and `--focus-ring-offset` via `.ab-focus-inset`) so rounded or
 * `overflow-hidden` modal ancestors do not clip the indicator (WCAG 2.2 SC 2.4.7).
 */
const SCROLLABLE_REGION_FOCUS_RING_CLASS = 'ab-focus-inset';

type ScrollableRegionElement = 'div' | 'pre';

type ScrollableRegionAccessibleName =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-label'?: string; 'aria-labelledby': string };

export type ScrollableRegionProps = {
  as?: ScrollableRegionElement;
  role?: 'region' | 'group';
  tabIndex?: number;
  className?: string;
  style?: React.CSSProperties;
  id?: string;
  'data-testid'?: string;
  'aria-describedby'?: string;
  children: React.ReactNode;
} & ScrollableRegionAccessibleName;

/**
 * Shared keyboard-focusable scrollable container primitive.
 *
 * Ensures non-interactive overflow regions are reachable via `Tab` and scrollable
 * with arrow keys / `PageUp` / `PageDown` across Chromium, Safari, and Firefox
 * (WCAG 2.2 SC 2.1.1, SC 2.4.7, SC 4.1.2, and SC 1.3.1).
 *
 * Use `role="region"` for standalone scrollable landmarks and `role="group"` for
 * repeated list items so assistive technology landmark lists stay concise.
 */
export const ScrollableRegion: React.FC<ScrollableRegionProps> = ({
  as = 'div',
  role = 'region',
  tabIndex = 0,
  className = '',
  style,
  id,
  'data-testid': dataTestId,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  children,
}) => {
  const resolvedClassName = `${SCROLLABLE_REGION_FOCUS_RING_CLASS} ${className}`.trim();

  if (as === 'pre') {
    return (
      <pre
        id={id}
        data-testid={dataTestId}
        role={role}
        tabIndex={tabIndex}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className={resolvedClassName}
        style={style}
      >
        {children}
      </pre>
    );
  }

  return (
    <div
      id={id}
      data-testid={dataTestId}
      role={role}
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      className={resolvedClassName}
      style={style}
    >
      {children}
    </div>
  );
};
