/**
 * Formats millisecond durations into compact human-readable transfer timing strings.
 */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
  const secs = ms / 1000;
  if (secs < 10) return `${secs.toFixed(2)}s`;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

/**
 * Formats second counts into compact live/ETA strings.
 */
export function formatSecondsCompact(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return '0.0s';
  return formatDurationMs(secs * 1000);
}

/**
 * Formats remaining transfer ETA seconds into a compact string with a " left" suffix,
 * returning an empty string for non-finite or near-zero (<= 0.3s) values.
 */
export function formatEtaRemaining(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0.3) return '';
  return `${formatSecondsCompact(secs)} left`;
}

/**
 * Formats byte counts cleanly for transfer summaries.
 */
export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(i >= 2 ? 1 : 0))} ${units[i]}`;
}
