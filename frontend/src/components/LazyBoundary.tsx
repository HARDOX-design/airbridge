import React, { Suspense, useEffect, useState } from 'react';

export interface LazyBoundaryProps {
  /** Descriptive status label announced by assistive technology while the lazy chunk loads. */
  label: string;
  /** Keep the loading status visually hidden (sr-only), e.g. for overlay modals or portals. */
  visuallyHidden?: boolean;
  /** Optional custom visual placeholder (such as a fixed-size skeleton) rendered alongside the status label. */
  visualFallback?: React.ReactNode;
  /** Delay in milliseconds before showing the visual spinner/text to avoid flicker on fast cached chunks. */
  delayMs?: number;
  /** Optional className applied to the visible loading container. */
  className?: string;
  'data-testid'?: string;
  children: React.ReactNode;
}

interface LazyFallbackProps {
  label: string;
  visuallyHidden: boolean;
  visualFallback?: React.ReactNode;
  delayMs: number;
  className?: string;
  'data-testid'?: string;
}

const LazyFallback: React.FC<LazyFallbackProps> = ({
  label,
  visuallyHidden,
  visualFallback,
  delayMs,
  className,
  'data-testid': dataTestId,
}) => {
  const [showVisual, setShowVisual] = useState(() => !visuallyHidden && delayMs <= 0);

  useEffect(() => {
    if (visuallyHidden || visualFallback || delayMs <= 0) {
      return;
    }
    const timer = globalThis.setTimeout(() => {
      setShowVisual(true);
    }, delayMs);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [delayMs, visualFallback, visuallyHidden]);

  if (visualFallback) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid={dataTestId}
        className={className}
      >
        {visualFallback}
        <span className="sr-only">{label}</span>
      </div>
    );
  }

  if (visuallyHidden || !showVisual) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid={dataTestId}
        className="sr-only"
        style={{ transitionProperty: 'none' }}
      >
        {label}
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid={dataTestId}
      className={
        className ||
        'flex items-center justify-center gap-2 py-8 px-4 text-xs font-medium'
      }
      style={{ color: 'var(--text-secondary)', transitionProperty: 'none' }}
    >
      <span
        aria-hidden="true"
        className="inline-block w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin shrink-0"
      />
      <span>{label}</span>
    </div>
  );
};

export const LazyBoundary: React.FC<LazyBoundaryProps> = ({
  label,
  visuallyHidden = false,
  visualFallback,
  delayMs = 150,
  className,
  'data-testid': dataTestId,
  children,
}) => (
  <Suspense
    fallback={
      <LazyFallback
        label={label}
        visuallyHidden={visuallyHidden}
        visualFallback={visualFallback}
        delayMs={delayMs}
        className={className}
        data-testid={dataTestId}
      />
    }
  >
    {children}
  </Suspense>
);
