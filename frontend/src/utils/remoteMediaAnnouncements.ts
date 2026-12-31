import type { TranslationKey } from '../i18n/types';
import type { MediaPlaybackStatus } from './remoteMedia';

export interface RemoteMediaAnnouncementSnapshot {
  allowRemoteMediaControl: boolean;
  status: MediaPlaybackStatus | null;
  title: string;
  muted: boolean | null;
}

export function getRemoteMediaStatusAnnouncement(
  prev: RemoteMediaAnnouncementSnapshot,
  next: RemoteMediaAnnouncementSnapshot,
  t: (key: TranslationKey) => string,
  volumePercent?: number | null
): string | null {
  const parts: string[] = [];

  if (prev.allowRemoteMediaControl !== next.allowRemoteMediaControl) {
    parts.push(
      `${t('tools.mediaTitle')}: ${t(next.allowRemoteMediaControl ? 'common.enabled' : 'common.disabled')}`
    );
  }

  if (next.allowRemoteMediaControl) {
    if ((prev.status !== next.status || prev.title !== next.title) && next.status !== null) {
      const statusText = t(
        next.status === 'playing'
          ? 'tools.mediaStatusPlaying'
          : next.status === 'paused'
            ? 'tools.mediaStatusPaused'
            : 'tools.mediaStatusStopped'
      );
      parts.push(next.title ? `${statusText}: ${next.title}` : statusText);
    }

    if (prev.muted !== next.muted && next.muted !== null) {
      if (next.muted) {
        parts.push(`${t('tools.mediaVolumeSliderAria')}: ${t('tools.mediaMutedShort')}`);
      } else if (prev.muted === true) {
        const volText =
          typeof volumePercent === 'number' && Number.isFinite(volumePercent)
            ? `${Math.max(0, Math.min(100, Math.round(volumePercent)))}%`
            : t('common.enabled');
        parts.push(`${t('tools.mediaVolumeSliderAria')}: ${volText}`);
      }
    }
  }

  return parts.length > 0 ? parts.join('. ') : null;
}
