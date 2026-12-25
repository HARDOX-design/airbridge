import React from 'react';

export type LiveStatusPoliteness = 'polite' | 'assertive';

export interface LiveStatusRegionProps {
  /** 'polite' renders role="status" aria-live="polite"; 'assertive' renders role="alert" aria-live="assertive". */
  politeness?: LiveStatusPoliteness;
  /** Whether a message is currently active. Defaults to whether children are present. */
  active?: boolean;
  /** Keep the live region visually hidden (sr-only) even when active. */
  visuallyHidden?: boolean;
  /** Optional className applied to the persistent outer live-region container when visible. */
  className?: string;
  /** Optional inline styles applied to the persistent outer live-region container when visible. */
  style?: React.CSSProperties;
  id?: string;
  /** Optional BCP-47 language tag (e.g. "en") for fallback passages per WCAG 2.2 Technique H58. */
  lang?: string;
  'data-testid'?: string;
  children?: React.ReactNode;
}

export const LiveStatusRegion: React.FC<LiveStatusRegionProps> = ({
  politeness = 'polite',
  active,
  visuallyHidden = false,
  className,
  style,
  id,
  lang,
  'data-testid': dataTestId,
  children,
}) => {
  const isActive =
    active ?? (children !== null && children !== undefined && children !== false && children !== '');
  const isHidden = visuallyHidden || !isActive;
  const resolvedClassName = isHidden ? 'sr-only' : className || undefined;

  const resolvedStyle: React.CSSProperties = isHidden
    ? { transitionProperty: 'none' }
    : { transitionProperty: 'none', ...style };

  return (
    <div
      id={id}
      lang={lang}
      role={politeness === 'assertive' ? 'alert' : 'status'}
      aria-live={politeness}
      aria-atomic="true"
      className={resolvedClassName}
      style={resolvedStyle}
      data-testid={dataTestId}
    >
      {isActive ? children : null}
    </div>
  );
};
