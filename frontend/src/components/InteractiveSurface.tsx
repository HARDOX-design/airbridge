import React from 'react';

/**
 * Shared focus-visible ring aligned with CSS tokens in `frontend/src/index.css`
 * (`--accent` and `--surface`) to satisfy WCAG 2.2 SC 2.4.7 Focus Visible (Level AA).
 */
export const INTERACTIVE_FOCUS_RING_CLASS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface)]';

export interface InteractiveSurfaceProps {
  children: React.ReactNode;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  onDragOver?: React.DragEventHandler<HTMLElement>;
  onDragLeave?: React.DragEventHandler<HTMLElement>;
  onDrop?: React.DragEventHandler<HTMLElement>;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  disabled?: boolean;
  'aria-label'?: string;
  'aria-pressed'?: boolean;
  'aria-describedby'?: string;
}

/**
 * Renders a native `<button type="button">` when `onClick` is active,
 * and a static `<div>` when inactive so non-interactive items do not
 * create dead tab stops or misleading roles.
 */
export const InteractiveSurface: React.FC<InteractiveSurfaceProps> = ({
  children,
  onClick,
  onDragOver,
  onDragLeave,
  onDrop,
  className = '',
  style,
  title,
  disabled = false,
  'aria-label': ariaLabel,
  'aria-pressed': ariaPressed,
  'aria-describedby': ariaDescribedBy,
}) => {
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        aria-describedby={ariaDescribedBy}
        title={title}
        style={style}
        className={`text-left cursor-pointer ${INTERACTIVE_FOCUS_RING_CLASS} ${className}`.trim()}
      >
        {children}
      </button>
    );
  }

  return (
    <div
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      title={title}
      style={style}
      className={className}
    >
      {children}
    </div>
  );
};

export type SwitchTone = 'success' | 'accent';

export interface SwitchTrackProps {
  checked: boolean;
  tone?: SwitchTone;
}

/**
 * Shared decorative switch track (`aria-hidden="true"`) backed by semantic
 * `--switch-track-*` tokens and RTL-aware thumb translation. Use inside
 * whole-card `<button type="button" role="switch">` controls to avoid nesting
 * interactive buttons.
 */
export const SwitchTrack: React.FC<SwitchTrackProps> = ({
  checked,
  tone,
}) => (
  <span
    aria-hidden="true"
    className={`inline-flex shrink-0 items-center w-7 h-4 p-0.5 rounded-full transition-colors ${
      checked
        ? tone === 'accent'
          ? 'bg-[var(--switch-track-on-accent)]'
          : 'bg-[var(--switch-track-on-success)]'
        : 'bg-[var(--switch-track-off)]'
    }`}
  >
    <span
      className={`block w-3 h-3 rounded-full bg-white shadow-sm transition-transform ${
        checked ? 'translate-x-3 rtl:-translate-x-3' : ''
      }`}
    />
  </span>
);
