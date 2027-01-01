import type { TranslationKey, TranslationParams } from '../i18n/types.ts';
import type { TransferJob } from './transferManager.ts';

export type PauseSnapshot = Record<
  string,
  { status: TransferJob['status']; pausedReason?: TransferJob['pausedReason'] }
>;

export type PauseAnnouncementJob = Pick<
  TransferJob,
  'id' | 'label' | 'status' | 'pausedReason'
>;

export function buildPauseSnapshot(jobs: readonly PauseAnnouncementJob[]): PauseSnapshot {
  const snapshot: PauseSnapshot = {};
  for (const job of jobs) {
    snapshot[job.id] = { status: job.status, pausedReason: job.pausedReason };
  }
  return snapshot;
}

export function getPauseTransitionAnnouncement(
  prev: PauseSnapshot,
  jobs: readonly PauseAnnouncementJob[],
  t: (key: TranslationKey, params?: TranslationParams) => string
): string | null {
  const announcements: string[] = [];
  for (const job of jobs) {
    if (job.status !== 'paused') continue;
    const previous = prev[job.id];
    const enteredPaused = !previous || previous.status !== 'paused';
    const enteredReasonPause =
      previous?.status === 'paused' &&
      previous.pausedReason !== job.pausedReason &&
      (job.pausedReason === 'offline' || job.pausedReason === 'background');
    if (enteredPaused || enteredReasonPause) {
      const key: TranslationKey =
        job.pausedReason === 'offline'
          ? 'transferTray.announcePausedOffline'
          : job.pausedReason === 'background'
            ? 'transferTray.announcePausedBackground'
            : 'transferTray.announcePaused';
      announcements.push(t(key, { label: job.label }));
    }
  }
  return announcements.length > 0 ? announcements.join('. ') : null;
}
