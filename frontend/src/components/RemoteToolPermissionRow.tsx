import React, { useId } from 'react';
import {
  INTERACTIVE_FOCUS_RING_CLASS,
  SwitchTrack,
  type SwitchTone,
} from './InteractiveSurface';
import { useTranslation } from '../i18n';
import { getAsyncActionControlState } from '../utils/aria';

export interface RemoteToolPermissionRowProps {
  checked: boolean;
  onToggle: () => void | Promise<void>;
  titleId: string;
  descriptionId?: string;
  disabled?: boolean;
  busy?: boolean;
  tone?: SwitchTone;
  className?: string;
  'data-testid'?: string;
}

/**
 * Shared host opt-in switch primitive for Remote Hardware Tools cards.
 * Binds `aria-labelledby` to its visible state text (`common.enabled` / `common.disabled`)
 * and the card title ID (WCAG 2.2 SC 2.5.3), renders semantic `SwitchTrack` contrast tokens
 * (SC 1.4.11), and preserves keyboard focus during async saves via `getAsyncActionControlState`
 * (SC 2.4.3).
 */
export const RemoteToolPermissionRow: React.FC<RemoteToolPermissionRowProps> = ({
  checked,
  onToggle,
  titleId,
  descriptionId,
  disabled = false,
  busy = false,
  tone,
  className = '',
  'data-testid': testId,
}) => {
  const { t } = useTranslation();
  const stateId = useId();
  const controlState = getAsyncActionControlState(disabled, busy);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={`${stateId} ${titleId}`}
      aria-describedby={descriptionId}
      data-testid={testId}
      disabled={controlState.disabled}
      aria-disabled={controlState['aria-disabled']}
      aria-busy={controlState['aria-busy']}
      onClick={() => {
        if (controlState.isInteractive) {
          void onToggle();
        }
      }}
      className={`ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2 ${INTERACTIVE_FOCUS_RING_CLASS} ${
        controlState.isInteractive
          ? 'cursor-pointer'
          : 'opacity-50 cursor-not-allowed'
      } ${className}`.trim()}
    >
      <span id={stateId}>
        {checked ? t('common.enabled') : t('common.disabled')}
      </span>
      <SwitchTrack checked={checked} tone={tone} />
    </button>
  );
};
