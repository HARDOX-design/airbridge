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
