/**
 * Merges one or more space-separated ARIA ID reference strings into a single
 * deduplicated space-separated string, or returns undefined if no tokens exist.
 */
export function mergeAriaDescribedBy(
  ...ids: Array<string | undefined | null>
): string | undefined {
  const tokens: string[] = [];
  for (const value of ids) {
    if (!value) continue;
    for (const token of value.split(/\s+/)) {
      if (token && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : undefined;
}

export interface AsyncActionControlState {
  disabled: boolean;
  'aria-disabled': true | undefined;
  'aria-busy': true | undefined;
  isBusyOnly: boolean;
  isInteractive: boolean;
}

/**
 * Separates permanent unavailability (`disabled`) from transient async work
 * (`busy`) so active buttons and switches stay in the focus order with
 * `aria-disabled="true"` and `aria-busy="true"` instead of dropping focus to
 * `document.body` or triggering modal focus-trap recovery.
 */
export function getAsyncActionControlState(
  disabled = false,
  busy = false
): AsyncActionControlState {
  const isDisabled = Boolean(disabled);
  const isBusyOnly = !isDisabled && Boolean(busy);
  return {
    disabled: isDisabled,
    'aria-disabled': isBusyOnly ? true : undefined,
    'aria-busy': isBusyOnly ? true : undefined,
    isBusyOnly,
    isInteractive: !isDisabled && !isBusyOnly,
  };
}
