import React from 'react';
import { Loader2 } from 'lucide-react';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { getAsyncActionControlState } from '../utils/aria';

export interface AsyncActionButtonProps {
  disabled?: boolean;
  busy?: boolean;
  busyLabel: string;
  idleLabel: string;
  icon?: React.ReactNode;
  busyIcon?: React.ReactNode;
  onClick: () => void | Promise<void>;
  className?: string;
  'data-testid'?: string;
  'aria-describedby'?: string;
  title?: string;
}

/**
 * Shared async action button that separates permanent unavailability (`disabled`)
 * from transient async work (`busy`) via `getAsyncActionControlState`. Keeps
 * keyboard focus on the button while in-flight (`aria-disabled="true"` +
 * `aria-busy="true"` without native `disabled`) to satisfy WCAG 2.2 SC 2.4.3.
 */
export const AsyncActionButton: React.FC<AsyncActionButtonProps> = ({
  disabled = false,
  busy = false,
  busyLabel,
  idleLabel,
  icon,
  busyIcon,
  onClick,
  className = 'ab-btn ab-btn-ghost',
  'data-testid': testId,
  'aria-describedby': ariaDescribedBy,
  title,
}) => {
  const controlState = getAsyncActionControlState(disabled, busy);
  const showBusy = controlState.isBusyOnly;

  return (
    <button
      type="button"
      disabled={controlState.disabled}
      aria-disabled={controlState['aria-disabled']}
      aria-busy={controlState['aria-busy']}
      aria-describedby={ariaDescribedBy}
      data-testid={testId}
      title={title}
      onClick={() => {
        if (controlState.isInteractive) {
          void onClick();
        }
      }}
      className={`${className} ${INTERACTIVE_FOCUS_RING_CLASS} ${
        controlState.isInteractive
          ? 'cursor-pointer'
          : 'opacity-50 cursor-not-allowed'
      }`.trim()}
    >
      {showBusy ? (
        busyIcon ?? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
      ) : (
        icon
      )}
      <span>{showBusy ? busyLabel : idleLabel}</span>
    </button>
  );
};
