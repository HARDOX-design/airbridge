import React from 'react';
import {
  INTERACTIVE_FOCUS_RING_CLASS,
  SwitchTrack,
  type SwitchTone,
  type SwitchTrackProps,
} from './InteractiveSurface';
import { getAsyncActionControlState } from '../utils/aria';

export { SwitchTrack, type SwitchTone, type SwitchTrackProps };

const SWITCH_TRACK_ON_CLASS_BY_TONE: Record<SwitchTone, string> = {
  success: 'bg-[var(--switch-track-on-success)]',
  accent: 'bg-[var(--switch-track-on-accent)]',
};

const SWITCH_TRACK_OFF_CLASS = 'bg-[var(--switch-track-off)]';

export interface AccessibleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  busy?: boolean;
  tone?: SwitchTone;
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
 * (`.ab-target-min` / `h-6 w-11`), SC 1.4.11 Non-text Contrast via semantic
 * `--switch-track-*` tokens, SC 2.4.3 async focus preservation via `busy`,
 * consistent focus-visible ring, and RTL-aware thumb translation.
 */
export const AccessibleSwitch: React.FC<AccessibleSwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  busy = false,
  tone = 'success',
  id,
  className = '',
  activeColor,
  inactiveColor,
  expandTouchTarget = false,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}) => {
  const controlState = getAsyncActionControlState(disabled, busy);
  const resolvedActiveColor = activeColor ?? SWITCH_TRACK_ON_CLASS_BY_TONE[tone];
  const resolvedInactiveColor = inactiveColor ?? SWITCH_TRACK_OFF_CLASS;

  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      disabled={controlState.disabled}
      aria-disabled={controlState['aria-disabled']}
      aria-busy={controlState['aria-busy']}
      onClick={() => {
        if (controlState.isInteractive) {
          onChange(!checked);
        }
      }}
      className={`ab-target-min relative justify-start h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${INTERACTIVE_FOCUS_RING_CLASS} ${
        controlState.isInteractive
          ? 'cursor-pointer'
          : 'opacity-50 cursor-not-allowed'
      } ${checked ? resolvedActiveColor : resolvedInactiveColor} ${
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
