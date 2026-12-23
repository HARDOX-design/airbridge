import React, { forwardRef } from 'react';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';

export type CompactButtonVariant = 'text' | 'icon' | 'pill';

export interface CompactButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /**
   * Visual presentation variant. All variants enforce WCAG 2.2 SC 2.5.8
   * Target Size (Minimum) (24x24 CSS px) via `.ab-target-min` or `.ab-target-pill`.
   */
  variant?: CompactButtonVariant;
  /**
   * Native button type. Defaults to `'button'` so compact controls inside forms
   * never trigger unintended submissions.
   */
  type?: 'button' | 'submit' | 'reset';
  /**
   * Expands the pointer hit area via a transparent `::after` pseudo-element on
   * coarse pointers (`@media (pointer: coarse)`) toward WCAG 2.2 SC 2.5.5
   * (44x44 CSS px). Keep disabled (`false`) inside tight button clusters or
   * `overflow-hidden` containers where expanded hit zones could overlap
   * adjacent targets or be clipped.
   */
  expandTouchTarget?: boolean;
  /**
   * Uses the inset two-color focus indicator (`.ab-focus-inset`) instead of an
   * offset ring so focus outlines stay visible inside `overflow-hidden`
   * containers such as the Dynamic Island.
   */
  insetFocus?: boolean;
}

const VARIANT_CLASSES: Record<CompactButtonVariant, string> = {
  text: 'ab-target-min rounded',
  icon: 'ab-target-min rounded-md',
  pill: 'ab-target-pill',
};

/**
 * Shared compact `<button type="button">` primitive enforcing WCAG 2.2 SC 2.5.8
 * Target Size (Minimum) (`min-w-6 min-h-6` / 24x24 CSS px), consistent
 * focus-visible styling, and opt-in coarse-pointer hit expansion.
 */
export const CompactButton = forwardRef<HTMLButtonElement, CompactButtonProps>(
  (
    {
      variant = 'text',
      type = 'button',
      expandTouchTarget = false,
      insetFocus = false,
      className = '',
      disabled = false,
      children,
      ...rest
    },
    ref
  ) => {
    const focusClass = insetFocus ? 'ab-focus-inset' : INTERACTIVE_FOCUS_RING_CLASS;
    const coarseHitClass = expandTouchTarget
      ? variant === 'icon'
        ? 'relative ab-compact-coarse-hit'
        : 'relative ab-compact-coarse-hit-y'
      : '';

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        className={`${VARIANT_CLASSES[variant]} ${focusClass} ${coarseHitClass} cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
        {...rest}
      >
        {children}
      </button>
    );
  }
);

CompactButton.displayName = 'CompactButton';
