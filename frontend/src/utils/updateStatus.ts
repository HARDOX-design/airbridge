import type { TranslationKey } from '../i18n/types.ts';

export type UpdateStatusState =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'error'
  | 'disabled'
  | 'unsupported';

export interface UpdateStatusInfo {
  currentVersion?: string | null;
  latestVersion?: string | null;
  downloadedVersion?: string | null;
  assetName?: string | null;
  status?: UpdateStatusState | string | null;
  enabled?: boolean;
  isStandalone?: boolean;
  releaseUrl?: string | null;
  checkedAt?: string | null;
}

export type TranslateFn = (
  key: TranslationKey,
  params?: Record<string, string | number>
) => string;

export const DEFAULT_RELEASES_URL = 'https://github.com/ursishant/airbridge/releases';

export function isVerifiedReleaseNotesUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'github.com') return false;
    return (
      parsed.pathname === '/ursishant/airbridge/releases' ||
      parsed.pathname.startsWith('/ursishant/airbridge/releases/')
    );
  } catch {
    return false;
  }
}

export function getSafeReleaseNotesUrl(info: UpdateStatusInfo | null | undefined): string {
  if (info && isVerifiedReleaseNotesUrl(info.releaseUrl)) {
    return info.releaseUrl;
  }
  return DEFAULT_RELEASES_URL;
}

export function formatVersionTag(version: string | null | undefined): string {
  if (!version || typeof version !== 'string') return '';
  const trimmed = version.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

export function formatLastCheckedLabel(
  checkedAt: string | null | undefined,
  locale: string,
  t: TranslateFn,
  nowMs: number = Date.now()
): string {
  if (!checkedAt) {
    return t('aboutUpdates.notCheckedYet');
  }
  const timestamp = Date.parse(checkedAt);
  if (!Number.isFinite(timestamp)) {
    return t('aboutUpdates.notCheckedYet');
  }

  const diffSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSeconds < 60) {
    return t('aboutUpdates.lastCheckedJustNow');
  }
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return t('aboutUpdates.lastCheckedMinutesAgo', { count: diffMinutes });
  }
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return t('aboutUpdates.lastCheckedHoursAgo', { count: diffHours });
  }
  try {
    const formatted = new Date(timestamp).toLocaleDateString(locale);
    return t('aboutUpdates.lastCheckedOn', { date: formatted });
  } catch {
    return t('aboutUpdates.lastCheckedOn', {
      date: new Date(timestamp).toISOString().slice(0, 10),
    });
  }
}

export function getUpdateStatusSummary(
  info: UpdateStatusInfo | null | undefined,
  isChecking: boolean,
  t: TranslateFn
): string {
  if (isChecking || info?.status === 'checking') {
    return t('aboutUpdates.statusChecking');
  }
  const status = info?.status;
  const latestTag = formatVersionTag(info?.latestVersion);
  const readyTag = formatVersionTag(info?.downloadedVersion || info?.latestVersion);

  switch (status) {
    case 'up_to_date':
      return t('aboutUpdates.statusUpToDate');
    case 'available':
      return latestTag
        ? t('aboutUpdates.statusAvailable', { version: latestTag })
        : t('aboutUpdates.statusAvailableGeneric');
    case 'downloading':
      return latestTag
        ? t('aboutUpdates.statusDownloading', { version: latestTag })
        : t('aboutUpdates.statusDownloadingGeneric');
    case 'ready':
      return readyTag
        ? t('aboutUpdates.statusReady', { version: readyTag })
        : t('aboutUpdates.statusReadyGeneric');
    case 'error':
      return t('aboutUpdates.statusError');
    case 'unsupported':
      return t('aboutUpdates.statusUnsupported');
    case 'disabled':
      return t('aboutUpdates.statusDisabled');
    case 'idle':
    default:
      return t('aboutUpdates.statusIdle');
  }
}
