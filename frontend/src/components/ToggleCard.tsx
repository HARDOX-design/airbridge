import React, { useId, useState } from 'react';
import { m } from 'framer-motion';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { useTranslation } from '../i18n';
import { getAsyncActionControlState } from '../utils/aria';

export type ToggleCardTone = 'success' | 'accent';

export interface ToggleCardProps {
  title: string;
  description: string;
  icon?: React.ReactNode;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  busy?: boolean;
  tone?: ToggleCardTone;
  className?: string;
}

const CHECKED_TRACK_CLASS_BY_TONE: Record<ToggleCardTone, string> = {
  success: 'bg-[var(--switch-track-on-success)]',
  accent: 'bg-[var(--switch-track-on-accent)]',
};

/**
 * Single-control toggle card that renders a native `<button type="button" role="switch">`
 * with a decorative switch track (`aria-hidden="true"`), avoiding nested interactive controls.
 * Accessible name is bound directly to the visible title (`aria-labelledby`) and context to
 * the visible description (`aria-describedby`) per WCAG 2.2 SC 2.5.3 (G211).
 */
export const ToggleCard: React.FC<ToggleCardProps> = ({
  title,
  description,
  icon,
  checked,
  onChange,
  disabled = false,
  busy = false,
  tone = 'success',
  className = '',
}) => {
  const { dir } = useTranslation();
  const [isPressed, setIsPressed] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const thumbDirection = dir === 'rtl' ? -1 : 1;
  const controlState = getAsyncActionControlState(disabled, busy);
  const activePressed = controlState.isInteractive && isPressed;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      disabled={controlState.disabled}
      aria-disabled={controlState['aria-disabled']}
      aria-busy={controlState['aria-busy']}
      onPointerDown={() => controlState.isInteractive && setIsPressed(true)}
      onPointerUp={() => setIsPressed(false)}
      onPointerCancel={() => setIsPressed(false)}
      onPointerLeave={() => setIsPressed(false)}
      onClick={() => {
        if (controlState.isInteractive) onChange();
      }}
      className={`ab-card w-full text-start rounded-2xl p-4 flex items-center justify-between gap-3 border border-black/[0.06] dark:border-white/[0.08] hover:border-black/20 dark:hover:border-white/20 select-none transition-all duration-150 ${INTERACTIVE_FOCUS_RING_CLASS} ${
        controlState.isInteractive
          ? 'cursor-pointer active:scale-[0.99]'
          : 'opacity-50 cursor-not-allowed'
      } ${className}`.trim()}
    >
      <span className="block min-w-0">
        <span className="font-display text-sm font-bold text-[#0F1115] dark:text-white flex items-center gap-1.5">
          {icon}
          <span id={titleId}>{title}</span>
        </span>
        <span
          id={descriptionId}
          className="block text-xs text-[var(--text-tertiary)] dark:text-[#94A3B8] mt-0.5"
        >
          {description}
        </span>
      </span>

      <span
        aria-hidden="true"
        className={`relative inline-flex h-[30px] w-[50px] shrink-0 items-center rounded-full p-[3px] transition-colors duration-250 ease-out ${
          checked ? CHECKED_TRACK_CLASS_BY_TONE[tone] : 'bg-[var(--switch-track-off)]'
        }`}
      >
        <m.span
          animate={{
            x: checked ? thumbDirection * (activePressed ? 17 : 20) : 0,
            width: activePressed ? 27 : 24,
          }}
          transition={{
            type: 'spring',
            stiffness: 700,
            damping: 35,
            mass: 0.8,
          }}
          className="pointer-events-none block h-[24px] rounded-full bg-white shadow-[0_2px_5px_rgba(0,0,0,0.18),0_1px_1px_rgba(0,0,0,0.1)] ring-0.5 ring-black/[0.04]"
        />
      </span>
    </button>
  );
};
