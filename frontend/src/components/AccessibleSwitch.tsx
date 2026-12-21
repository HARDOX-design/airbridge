import React from 'react';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';

export interface AccessibleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  activeColor?: string;
  inactiveColor?: string;
  /**
   * Expands the hit area vertically via a transparent pseudo-element on coarse
   * pointers (`@media (pointer: coarse)`) to approach 44x44 CSS px when layout
   * spacing permits without overlapping adjacent controls.
   */
  expandTouchTarget?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
}

/**
 * Shared inline `<button type="button" role="switch">` control meeting
 * WCAG 2.2 SC 2.5.8 Target Size (Minimum) via a guaranteed 44x24 CSS px track
 * (`.ab-target-min` / `h-6 w-11`), consistent focus-visible ring, and RTL-aware
 * thumb translation.
 */
export const AccessibleSwitch: React.FC<AccessibleSwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  id,
  className = '',
  activeColor = 'bg-emerald-500',
  inactiveColor = 'bg-zinc-300 dark:bg-zinc-700',
  expandTouchTarget = false,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}) => {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      onClick={() => {
        if (!disabled) {
          onChange(!checked);
        }
      }}
      className={`ab-target-min relative justify-start h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS} ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      } ${checked ? activeColor : inactiveColor} ${
        expandTouchTarget ? 'ab-switch-coarse-hit' : ''
      } ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
          checked ? 'translate-x-5 rtl:-translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  );
};
